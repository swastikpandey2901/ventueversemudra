-- ==============================================================================
-- 1. RESET ALL 30 STOCKS TO START / IPO PRICE (BACK TO SQUARE 1)
-- 2. CALENDAR-CONNECTED MARKET CONTROL & ADMIN ON/OFF POWER SWITCH
-- ==============================================================================

-- A. RESET ALL STOCKS TO IPO PRICE (start_price)
DO $$
DECLARE
  v_now_ms BIGINT := (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT;
  v_time_str TEXT := TO_CHAR(NOW(), 'HH12:MI am');
BEGIN
  UPDATE public.stocks
  SET
    current_price = start_price,
    previous_price = start_price,
    buy_volume = 0,
    sell_volume = 0,
    pending_shock = NULL,
    pending_shock_at = NULL,
    price_history = jsonb_build_array(
      jsonb_build_object(
        'price', start_price,
        'timestamp', v_now_ms - 10000,
        'time', v_time_str,
        'open', start_price,
        'high', start_price,
        'low', start_price,
        'close', start_price,
        'isBullish', true,
        'changePct', 0
      ),
      jsonb_build_object(
        'price', start_price,
        'timestamp', v_now_ms,
        'time', v_time_str,
        'open', start_price,
        'high', start_price,
        'low', start_price,
        'close', start_price,
        'isBullish', true,
        'changePct', 0
      )
    ),
    updated_at = NOW();

  UPDATE public.event_config
  SET crash_recovery_ticks = 0, updated_at = NOW()
  WHERE id = 'main';
END $$;

SELECT public.refresh_market_snapshot();

-- B. CALENDAR-CONNECTED MARKET OPEN/CLOSE & ADMIN ON/OFF SWITCH
ALTER TABLE public.event_config
ADD COLUMN IF NOT EXISTS auto_schedule BOOLEAN DEFAULT TRUE;

CREATE OR REPLACE FUNCTION public.is_market_open()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_cfg RECORD;
  v_now TIMESTAMPTZ;
BEGIN
  SELECT * INTO v_cfg FROM public.event_config WHERE id = 'main';
  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  -- Manual Master Switch OFF or Paused -> strictly CLOSED (never self-starts)
  IF v_cfg.is_active IS FALSE OR v_cfg.is_paused IS TRUE THEN
    RETURN FALSE;
  END IF;

  -- Calendar Schedule Check (when auto_schedule is TRUE)
  IF COALESCE(v_cfg.auto_schedule, TRUE) IS TRUE THEN
    v_now := NOW();
    IF v_cfg.start_date IS NOT NULL AND v_now < v_cfg.start_date THEN
      RETURN FALSE;
    END IF;
    IF v_cfg.end_date IS NOT NULL AND v_now > v_cfg.end_date THEN
      RETURN FALSE;
    END IF;
  END IF;

  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.is_market_open() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_market_open() TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.admin_toggle_market_power(
  p_open BOOLEAN
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role TEXT;
BEGIN
  SELECT role INTO v_role FROM public.profiles WHERE id = auth.uid();
  IF v_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Access denied. Administrator privileges required.';
  END IF;

  UPDATE public.event_config
  SET
    is_active = p_open,
    is_paused = NOT p_open,
    updated_at = NOW()
  WHERE id = 'main';

  RETURN jsonb_build_object(
    'success', true,
    'is_active', p_open,
    'is_paused', NOT p_open,
    'is_open', public.is_market_open(),
    'message', CASE WHEN p_open THEN 'Market turned ON successfully.' ELSE 'Market turned OFF and halted.' END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_toggle_market_power(BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_toggle_market_power(BOOLEAN) TO authenticated;

CREATE OR REPLACE FUNCTION public.admin_set_market_status(
  p_is_active BOOLEAN,
  p_is_paused BOOLEAN,
  p_start_date TIMESTAMPTZ DEFAULT NULL,
  p_end_date TIMESTAMPTZ DEFAULT NULL,
  p_auto_schedule BOOLEAN DEFAULT TRUE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role TEXT;
  v_open BOOLEAN;
BEGIN
  SELECT role INTO v_role FROM public.profiles WHERE id = auth.uid();
  IF v_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Access denied. Administrator privileges required.';
  END IF;

  UPDATE public.event_config
  SET
    is_active = p_is_active,
    is_paused = p_is_paused,
    start_date = p_start_date,
    end_date = p_end_date,
    auto_schedule = p_auto_schedule,
    updated_at = NOW()
  WHERE id = 'main';

  v_open := public.is_market_open();

  RETURN jsonb_build_object(
    'success', true,
    'is_active', p_is_active,
    'is_paused', p_is_paused,
    'is_open', v_open,
    'auto_schedule', p_auto_schedule,
    'start_date', p_start_date,
    'end_date', p_end_date
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_set_market_status(BOOLEAN, BOOLEAN, TIMESTAMPTZ, TIMESTAMPTZ, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_set_market_status(BOOLEAN, BOOLEAN, TIMESTAMPTZ, TIMESTAMPTZ, BOOLEAN) TO authenticated;

-- C. UPDATE execute_market_cycle() TO ENFORCE is_market_open() (8s COOLDOWN + GOLD/SILVER/MF)
CREATE OR REPLACE FUNCTION public.execute_market_cycle()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_cfg RECORD;
  v_now_ms BIGINT;
  v_last_tick_ms BIGINT;
  v_stock RECORD;
  v_net_flow NUMERIC;
  v_effective_price NUMERIC;
  v_market_depth NUMERIC;
  v_raw_ratio NUMERIC;
  v_impact NUMERIC;
  v_jitter NUMERIC;
  v_recovery_drift NUMERIC := 0.0;
  v_new_price NUMERIC;
  v_shock_at BIGINT;
  v_shock_impact NUMERIC := 0.0;
  v_clear_shock BOOLEAN := FALSE;
  v_candle_high NUMERIC;
  v_candle_low NUMERIC;
  v_candle JSONB;
  v_time_str TEXT;
  v_recovery_active BOOLEAN := FALSE;
  v_history JSONB;
BEGIN
  PERFORM pg_advisory_xact_lock(98234101);

  -- Strict read-only check: never self-starts when OFF or outside calendar window
  IF NOT public.is_market_open() THEN
    RETURN jsonb_build_object('success', false, 'reason', 'market_closed');
  END IF;

  SELECT is_active, is_paused, COALESCE(crash_recovery_ticks, 0) AS crash_recovery_ticks, updated_at
  INTO v_cfg
  FROM public.event_config
  WHERE id = 'main'
  FOR UPDATE;

  v_now_ms := (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT;
  v_last_tick_ms := COALESCE((EXTRACT(EPOCH FROM v_cfg.updated_at) * 1000)::BIGINT, 0);

  IF (v_now_ms - v_last_tick_ms) < 8000 THEN
    RETURN jsonb_build_object('success', false, 'reason', 'cooldown_active', 'remaining_ms', 8000 - (v_now_ms - v_last_tick_ms));
  END IF;

  IF v_cfg.crash_recovery_ticks > 0 THEN
    v_recovery_active := TRUE;
    UPDATE public.event_config
    SET crash_recovery_ticks = GREATEST(0, v_cfg.crash_recovery_ticks - 1), updated_at = NOW()
    WHERE id = 'main';
  ELSE
    UPDATE public.event_config SET updated_at = NOW() WHERE id = 'main';
  END IF;

  v_time_str := TO_CHAR(NOW(), 'HH12:MI am');

  FOR v_stock IN SELECT * FROM public.stocks LOOP
    v_net_flow := COALESCE(v_stock.buy_volume, 0) - COALESCE(v_stock.sell_volume, 0);
    v_effective_price := GREATEST(100.0, LEAST(1000.0, COALESCE(v_stock.current_price, 100.0)));
    v_market_depth := v_effective_price * COALESCE(v_stock.liquidity_factor, 300000.0);
    v_raw_ratio := v_net_flow / GREATEST(1.0, v_market_depth);

    v_impact := 0.05 * (v_raw_ratio / (1.0 + ABS(v_raw_ratio / 0.025)));
    v_jitter := (random() - 0.5) * 2.0 * 0.012;

    IF v_recovery_active THEN
      v_recovery_drift := random() * 0.007 + 0.004;
    ELSE
      v_recovery_drift := 0.0;
    END IF;

    v_shock_at := v_stock.pending_shock_at;
    v_shock_impact := 0.0;
    v_clear_shock := FALSE;

    IF v_stock.pending_shock IS NOT NULL AND v_shock_at IS NOT NULL AND v_shock_at > 1 THEN
      IF v_now_ms >= v_shock_at THEN
        v_shock_impact := v_stock.pending_shock / 100.0;
        v_clear_shock := TRUE;
      END IF;
    END IF;

    v_new_price := ROUND((GREATEST(1.0, v_stock.current_price * (1.0 + v_impact + v_jitter + v_recovery_drift + v_shock_impact)))::NUMERIC, 2);
    v_candle_high := ROUND((GREATEST(v_stock.current_price, v_new_price) * (1.0 + random() * 0.007 + 0.002))::NUMERIC, 2);
    v_candle_low := ROUND((LEAST(v_stock.current_price, v_new_price) * (1.0 - (random() * 0.007 + 0.002)))::NUMERIC, 2);

    v_candle := jsonb_build_object(
      'price', v_new_price,
      'timestamp', v_now_ms,
      'time', v_time_str,
      'open', v_stock.current_price,
      'high', v_candle_high,
      'low', v_candle_low,
      'close', v_new_price,
      'isBullish', (v_new_price >= v_stock.current_price),
      'changePct', CASE WHEN v_stock.current_price > 0 THEN ROUND((((v_new_price - v_stock.current_price) / v_stock.current_price) * 100.0)::NUMERIC, 2) ELSE 0 END
    );

    v_history := COALESCE(v_stock.price_history, '[]'::jsonb);
    IF jsonb_array_length(v_history) >= 100 THEN
      v_history := v_history - 0;
    END IF;
    v_history := v_history || jsonb_build_array(v_candle);

    UPDATE public.stocks
    SET
      previous_price = current_price,
      current_price = v_new_price,
      price_history = v_history,
      buy_volume = 0,
      sell_volume = 0,
      pending_shock = CASE WHEN v_clear_shock THEN NULL ELSE pending_shock END,
      pending_shock_at = CASE WHEN v_clear_shock THEN NULL ELSE pending_shock_at END,
      updated_at = NOW()
    WHERE ticker = v_stock.ticker;
  END LOOP;

  FOR v_stock IN SELECT symbol AS ticker, current_price, price_history FROM public.commodities LOOP
    v_new_price := ROUND(GREATEST(10.0, v_stock.current_price * (1.0 + ((random() - 0.48) * 0.008) + (CASE WHEN v_recovery_active THEN 0.004 ELSE 0.0 END)))::NUMERIC, 2);
    v_history := COALESCE(v_stock.price_history, '[]'::jsonb);
    IF jsonb_array_length(v_history) >= 100 THEN
      v_history := v_history - 0;
    END IF;
    v_history := v_history || jsonb_build_array(jsonb_build_object('price', v_new_price, 'timestamp', v_now_ms));

    UPDATE public.commodities
    SET previous_price = current_price, current_price = v_new_price, price_history = v_history, updated_at = NOW()
    WHERE symbol = v_stock.ticker;
  END LOOP;

  FOR v_stock IN SELECT id AS ticker, nav AS current_price, daily_return_rate AS liquidity_factor, price_history FROM public.mutual_funds LOOP
    v_new_price := ROUND(GREATEST(1.0, v_stock.current_price * (1.0 + (COALESCE(v_stock.liquidity_factor, 0.005) / 100.0) + ((random() - 0.42) * 0.001) + (CASE WHEN v_recovery_active THEN 0.003 ELSE 0.0 END)))::NUMERIC, 3);
    v_history := COALESCE(v_stock.price_history, '[]'::jsonb);
    IF jsonb_array_length(v_history) >= 100 THEN
      v_history := v_history - 0;
    END IF;
    v_history := v_history || jsonb_build_array(jsonb_build_object('price', v_new_price, 'timestamp', v_now_ms));

    UPDATE public.mutual_funds
    SET nav = v_new_price, price_history = v_history, updated_at = NOW()
    WHERE id = v_stock.ticker;
  END LOOP;

  PERFORM public.refresh_market_snapshot();

  RETURN jsonb_build_object('success', true, 'timestamp', v_now_ms, 'stocks_updated', 30);
END;
$$;

REVOKE ALL ON FUNCTION public.execute_market_cycle() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.execute_market_cycle() TO anon, authenticated;

NOTIFY pgrst, 'reload schema';
