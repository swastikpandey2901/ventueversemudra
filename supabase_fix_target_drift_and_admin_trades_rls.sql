-- ==============================================================================
-- 1. FIX "permission denied for table stocks" IN MOVE TO TARGET MODE
-- 2. WIDEN pending_shock TO NUMERIC(12, 2) SO HIGH-PRICED STOCK TARGETS FIT
-- 3. ADD GRADUAL AI DRIFT (v_shock_at < 0) TO execute_market_cycle()
-- 4. ALLOW ADMINS TO READ PARTICIPANT TRADES / HOLDINGS / SAVINGS
-- ==============================================================================

ALTER TABLE public.stocks
ALTER COLUMN pending_shock TYPE NUMERIC(12, 2);

CREATE OR REPLACE FUNCTION public.admin_set_stock_target(
  p_ticker TEXT,
  p_target_price NUMERIC DEFAULT NULL,
  p_target_timestamp BIGINT DEFAULT NULL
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

  IF p_target_price IS NULL OR p_target_timestamp IS NULL THEN
    UPDATE public.stocks
    SET pending_shock = NULL, pending_shock_at = NULL, updated_at = NOW()
    WHERE ticker = p_ticker;

    RETURN jsonb_build_object('success', true, 'ticker', p_ticker, 'cleared', true);
  END IF;

  IF p_target_price < 1 THEN
    RAISE EXCEPTION 'Target price must be at least 1.';
  END IF;

  UPDATE public.stocks
  SET
    pending_shock = ROUND(p_target_price::NUMERIC, 2),
    pending_shock_at = -ABS(p_target_timestamp),
    updated_at = NOW()
  WHERE ticker = p_ticker;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Stock ticker % not found.', p_ticker;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'ticker', p_ticker,
    'target_price', ROUND(p_target_price::NUMERIC, 2),
    'target_timestamp', p_target_timestamp
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_set_stock_target(TEXT, NUMERIC, BIGINT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_set_stock_target(TEXT, NUMERIC, BIGINT) TO authenticated;

-- Update execute_market_cycle() to support BOTH news shocks (v_shock_at > 1) and AI Target Drift (v_shock_at < 0)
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
  v_target_ms BIGINT;
  v_remaining_ms BIGINT;
  v_cycles_left NUMERIC;
  v_step_delta NUMERIC;
  v_candle_high NUMERIC;
  v_candle_low NUMERIC;
  v_candle JSONB;
  v_time_str TEXT;
  v_recovery_active BOOLEAN := FALSE;
  v_history JSONB;
BEGIN
  PERFORM pg_advisory_xact_lock(98234101);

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

    IF v_stock.pending_shock IS NOT NULL AND v_shock_at IS NOT NULL AND v_shock_at < 0 THEN
      -- AI Target Drift Mode (negative timestamp = deadline ms, pending_shock = target price)
      v_target_ms := ABS(v_shock_at);
      v_remaining_ms := v_target_ms - v_now_ms;

      IF v_remaining_ms <= 0 THEN
        v_new_price := ROUND(GREATEST(1.0, v_stock.pending_shock)::NUMERIC, 2);
        v_clear_shock := TRUE;
      ELSE
        v_cycles_left := GREATEST(1.0, v_remaining_ms / 10000.0);
        v_step_delta := (v_stock.pending_shock - v_stock.current_price) / v_cycles_left;
        v_new_price := ROUND((GREATEST(1.0, v_stock.current_price + v_step_delta + (v_stock.current_price * (v_jitter * 0.35))))::NUMERIC, 2);
      END IF;
    ELSE
      IF v_stock.pending_shock IS NOT NULL AND v_shock_at IS NOT NULL AND v_shock_at > 1 THEN
        IF v_now_ms >= v_shock_at THEN
          v_shock_impact := v_stock.pending_shock / 100.0;
          v_clear_shock := TRUE;
        END IF;
      END IF;

      v_new_price := ROUND((GREATEST(1.0, v_stock.current_price * (1.0 + v_impact + v_jitter + v_recovery_drift + v_shock_impact)))::NUMERIC, 2);
    END IF;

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

-- Admin read policies for trades, holdings, and savings (so God Panel & User Inspector show participant data)
DROP POLICY IF EXISTS "Users can only read own trades" ON public.trades;
DROP POLICY IF EXISTS "Users read own trades or admin" ON public.trades;
CREATE POLICY "Users read own trades or admin"
ON public.trades FOR SELECT TO authenticated
USING (
  auth.uid() = user_id
  OR EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin')
);

DROP POLICY IF EXISTS "Users can only read own holdings" ON public.holdings;
DROP POLICY IF EXISTS "Users read own holdings or admin" ON public.holdings;
CREATE POLICY "Users read own holdings or admin"
ON public.holdings FOR SELECT TO authenticated
USING (
  auth.uid() = user_id
  OR EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin')
);

DROP POLICY IF EXISTS "Users read own savings" ON public.savings;
DROP POLICY IF EXISTS "Users read own savings or admin" ON public.savings;
CREATE POLICY "Users read own savings or admin"
ON public.savings FOR SELECT TO authenticated
USING (
  auth.uid() = user_id
  OR EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin')
);

NOTIFY pgrst, 'reload schema';
