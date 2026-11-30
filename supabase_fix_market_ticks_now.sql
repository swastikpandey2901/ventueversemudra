-- ==============================================================================
-- URGENT FIX: RESTORE LIVE MARKET SHARE PRICE UPDATES & FASTER TICKS
-- Fixes:
--   1. Grants execute_market_cycle() to both anon & authenticated (fixes 42501 permission denied)
--   2. Removes any non-existent day_high / day_low column references
--   3. Properly updates previous_price, current_price, price_history, & resets buy/sell volume
--   4. Reduces cooldown from 25s -> 15s so the 20s frontend heartbeat never skips cycles
--   5. Calls refresh_market_snapshot() so Realtime updates all connected users immediately
-- ==============================================================================

ALTER TABLE public.event_config
ADD COLUMN IF NOT EXISTS crash_recovery_ticks INT DEFAULT 0;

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

  SELECT is_active, is_paused, COALESCE(crash_recovery_ticks, 0) AS crash_recovery_ticks, updated_at
  INTO v_cfg
  FROM public.event_config
  WHERE id = 'main'
  FOR UPDATE;

  IF NOT FOUND OR v_cfg.is_active IS FALSE OR v_cfg.is_paused IS TRUE THEN
    RETURN jsonb_build_object('success', false, 'reason', 'market_closed_or_paused');
  END IF;

  v_now_ms := (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT;
  v_last_tick_ms := COALESCE((EXTRACT(EPOCH FROM v_cfg.updated_at) * 1000)::BIGINT, 0);

  -- 15-second cooldown (aligns cleanly with 20s client heartbeat without skipping every other cycle)
  IF (v_now_ms - v_last_tick_ms) < 15000 THEN
    RETURN jsonb_build_object('success', false, 'reason', 'cooldown_active', 'remaining_ms', 15000 - (v_now_ms - v_last_tick_ms));
  END IF;

  IF v_cfg.crash_recovery_ticks > 0 THEN
    v_recovery_active := TRUE;
    UPDATE public.event_config
    SET
      crash_recovery_ticks = GREATEST(0, v_cfg.crash_recovery_ticks - 1),
      updated_at = NOW()
    WHERE id = 'main';
  ELSE
    UPDATE public.event_config
    SET updated_at = NOW()
    WHERE id = 'main';
  END IF;

  v_time_str := TO_CHAR(NOW(), 'HH12:MI am');

  FOR v_stock IN SELECT * FROM public.stocks LOOP
    v_net_flow := COALESCE(v_stock.buy_volume, 0) - COALESCE(v_stock.sell_volume, 0);
    v_effective_price := GREATEST(100.0, LEAST(1000.0, COALESCE(v_stock.current_price, 100.0)));
    v_market_depth := v_effective_price * COALESCE(v_stock.liquidity_factor, 300000.0);
    v_raw_ratio := v_net_flow / GREATEST(1.0, v_market_depth);

    v_impact := 0.05 * (v_raw_ratio / (1.0 + ABS(v_raw_ratio / 0.025)));
    v_jitter := (random() - 0.5) * 2.0 * 0.012; -- ±1.2% realistic tick movement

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

  IF v_recovery_active THEN
    UPDATE public.commodities
    SET
      current_price = ROUND((current_price * (1.0 + random() * 0.005 + 0.003))::NUMERIC, 2),
      updated_at = NOW();

    UPDATE public.mutual_funds
    SET
      nav = ROUND((nav * (1.0 + random() * 0.004 + 0.002))::NUMERIC, 2),
      updated_at = NOW();
  END IF;

  PERFORM public.refresh_market_snapshot();

  RETURN jsonb_build_object(
    'success', true,
    'timestamp', v_now_ms,
    'stocks_updated', 30
  );
END;
$$;

REVOKE ALL ON FUNCTION public.execute_market_cycle() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.execute_market_cycle() TO anon, authenticated;

-- Trigger one immediate tick right now so prices update instantly
UPDATE public.event_config
SET is_active = TRUE, is_paused = FALSE, updated_at = NOW() - INTERVAL '1 minute'
WHERE id = 'main';

SELECT public.execute_market_cycle();
