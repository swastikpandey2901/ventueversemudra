-- ==============================================================================
-- ADMIN MODERATION & BLACK SWAN AI MARKET CRASH MIGRATION
-- 1. Leaderboard Moderation: Hide/Unhide participant & Purge/Delete participant
-- 2. AI Market Crash Engine: Plunges all 30 stocks, commodities & funds
-- 3. Post-Crash Recovery: Slow, steady upward V-shaped price recovery over cycles
-- ==============================================================================

-- 1. ADD COLUMNS
ALTER TABLE public.profiles 
ADD COLUMN IF NOT EXISTS is_hidden_from_leaderboard BOOLEAN DEFAULT FALSE;

ALTER TABLE public.event_config 
ADD COLUMN IF NOT EXISTS crash_recovery_ticks INT DEFAULT 0;


-- 2. UPDATE PUBLIC LEADERBOARD RPC (EXCLUDES HIDDEN & TESTER PARTICIPANTS)
DROP FUNCTION IF EXISTS public.get_public_leaderboard();

CREATE OR REPLACE FUNCTION public.get_public_leaderboard()
RETURNS TABLE (
  participant_id TEXT,
  name TEXT,
  net_worth NUMERIC
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY
  WITH user_stock_holdings AS (
    SELECT
      h.user_id,
      COALESCE(SUM(h.quantity * COALESCE(s.current_price, 0)), 0) AS stocks_value
    FROM public.holdings h
    JOIN public.stocks s ON s.ticker = h.ticker
    WHERE h.quantity > 0
    GROUP BY h.user_id
  ),
  user_commodity_holdings AS (
    SELECT
      ch.user_id,
      COALESCE(SUM(ch.quantity * COALESCE(c.current_price, 0)), 0) AS commodities_value
    FROM public.commodity_holdings ch
    JOIN public.commodities c ON c.symbol = ch.symbol
    WHERE ch.quantity > 0
    GROUP BY ch.user_id
  ),
  user_mf_holdings AS (
    SELECT
      mfh.user_id,
      COALESCE(SUM(mfh.units * COALESCE(mf.nav, 0)), 0) AS mf_value
    FROM public.mf_holdings mfh
    JOIN public.mutual_funds mf ON mf.id = mfh.fund_id
    WHERE mfh.units > 0
    GROUP BY mfh.user_id
  ),
  user_active_savings AS (
    SELECT
      sv.user_id,
      COALESCE(SUM(sv.amount), 0) AS savings_value
    FROM public.savings sv
    WHERE sv.status = 'active'
    GROUP BY sv.user_id
  )
  SELECT
    p.participant_id::TEXT,
    p.name::TEXT,
    ROUND(
      COALESCE(p.cash, 0) +
      COALESCE(sh.stocks_value, 0) +
      COALESCE(ch.commodities_value, 0) +
      COALESCE(mfh.mf_value, 0) +
      COALESCE(sv.savings_value, 0),
      2
    ) AS net_worth
  FROM public.profiles p
  LEFT JOIN user_stock_holdings sh ON sh.user_id = p.id
  LEFT JOIN user_commodity_holdings ch ON ch.user_id = p.id
  LEFT JOIN user_mf_holdings mfh ON mfh.user_id = p.id
  LEFT JOIN user_active_savings sv ON sv.user_id = p.id
  WHERE p.role != 'admin'
    AND p.participant_id ILIKE 'MUDRA%'
    AND p.participant_id NOT ILIKE 'TRIAL%'
    AND COALESCE(p.is_hidden_from_leaderboard, FALSE) = FALSE
  ORDER BY net_worth DESC, p.created_at ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_public_leaderboard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_leaderboard() TO anon, authenticated;


-- 3. ADMIN RPC: TOGGLE LEADERBOARD VISIBILITY
CREATE OR REPLACE FUNCTION public.admin_toggle_leaderboard_visibility(
  p_user_id UUID,
  p_hide BOOLEAN
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role TEXT;
  v_target_name TEXT;
  v_participant_id TEXT;
BEGIN
  -- Verify caller is admin
  SELECT role INTO v_caller_role FROM public.profiles WHERE id = auth.uid();
  IF v_caller_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Unauthorized: Only administrators can modify leaderboard visibility';
  END IF;

  UPDATE public.profiles
  SET 
    is_hidden_from_leaderboard = p_hide,
    updated_at = NOW()
  WHERE id = p_user_id
  RETURNING name, participant_id INTO v_target_name, v_participant_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target user not found';
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'user_id', p_user_id,
    'participant_id', v_participant_id,
    'name', v_target_name,
    'is_hidden', p_hide,
    'message', CASE WHEN p_hide THEN 'Participant is now hidden from public leaderboard.' ELSE 'Participant is now visible on public leaderboard.' END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_toggle_leaderboard_visibility(UUID, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_toggle_leaderboard_visibility(UUID, BOOLEAN) TO authenticated;


-- 4. ADMIN RPC: PERMANENTLY DELETE USER (PURGE)
CREATE OR REPLACE FUNCTION public.admin_delete_user(
  p_user_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role TEXT;
  v_target_name TEXT;
  v_participant_id TEXT;
BEGIN
  -- Verify caller is admin
  SELECT role INTO v_caller_role FROM public.profiles WHERE id = auth.uid();
  IF v_caller_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Unauthorized: Only administrators can delete participants';
  END IF;

  SELECT name, participant_id INTO v_target_name, v_participant_id
  FROM public.profiles
  WHERE id = p_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target user not found';
  END IF;

  -- Delete all participant data across tables
  DELETE FROM public.trades WHERE user_id = p_user_id;
  DELETE FROM public.holdings WHERE user_id = p_user_id;
  DELETE FROM public.savings WHERE user_id = p_user_id;
  DELETE FROM public.commodity_holdings WHERE user_id = p_user_id;
  DELETE FROM public.mf_holdings WHERE user_id = p_user_id;
  DELETE FROM public.audit_logs WHERE user_id = p_user_id;
  DELETE FROM public.purchases WHERE user_id = p_user_id;
  DELETE FROM public.profiles WHERE id = p_user_id;

  -- Remove from auth.users so they cannot log in again
  DELETE FROM auth.users WHERE id = p_user_id;

  RETURN jsonb_build_object(
    'success', true,
    'user_id', p_user_id,
    'participant_id', v_participant_id,
    'name', v_target_name,
    'message', 'Participant permanently purged from database, leaderboard, and authentication.'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_delete_user(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_delete_user(UUID) TO authenticated;


-- 5. ADMIN RPC: TRIGGER AI BLACK SWAN MARKET CRASH
CREATE OR REPLACE FUNCTION public.admin_trigger_market_crash(
  p_headline TEXT,
  p_body TEXT,
  p_stock_drop_pct NUMERIC DEFAULT 15.0,
  p_commodity_drop_pct NUMERIC DEFAULT 8.0,
  p_fund_drop_pct NUMERIC DEFAULT 6.0,
  p_recovery_ticks INT DEFAULT 20
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role TEXT;
  v_all_tickers TEXT[] := '{}';
  v_news_id UUID;
  v_stock RECORD;
  v_drop_factor NUMERIC;
  v_new_price NUMERIC;
  v_candle_high NUMERIC;
  v_candle_low NUMERIC;
  v_candle JSONB;
  v_time_str TEXT;
BEGIN
  -- Verify caller is admin
  SELECT role INTO v_caller_role FROM public.profiles WHERE id = auth.uid();
  IF v_caller_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Unauthorized: Only administrators can trigger a market crash';
  END IF;

  -- Gather all 30 tickers
  SELECT COALESCE(ARRAY_AGG(ticker), '{}'::TEXT[]) INTO v_all_tickers FROM public.stocks;

  -- 1. Insert Breaking Crash News into public.news
  INSERT INTO public.news (
    headline,
    body,
    tickers,
    sentiment,
    shock_percent,
    ai_reasoning,
    engine,
    status,
    applied_at,
    created_at
  )
  VALUES (
    p_headline,
    COALESCE(p_body, 'Emergency economic broadcast: broad liquidity panic and mass institutional sell-offs trigger an aggressive market-wide correction.'),
    v_all_tickers,
    'negative',
    -ABS(p_stock_drop_pct),
    'Admin triggered Black Swan market crash across all equities, commodities, and funds.',
    'ai_crash',
    'applied',
    (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT,
    NOW()
  )
  RETURNING id INTO v_news_id;

  v_time_str := TO_CHAR(NOW(), 'HH12:MI am');

  -- 2. Instantly Crash ALL 30 STOCKS with realistic variance (-0.85x to -1.15x)
  FOR v_stock IN SELECT * FROM public.stocks LOOP
    -- Drop factor with slight stock-by-stock variance
    v_drop_factor := (p_stock_drop_pct / 100.0) * (0.85 + (random() * 0.30));
    v_new_price := ROUND(GREATEST(1.0, v_stock.current_price * (1.0 - v_drop_factor)), 2);

    v_candle_high := ROUND(GREATEST(v_stock.current_price, v_new_price) * 1.002, 2);
    v_candle_low := ROUND(v_new_price * 0.995, 2);

    v_candle := jsonb_build_object(
      'time', v_time_str,
      'open', v_stock.current_price,
      'high', v_candle_high,
      'low', v_candle_low,
      'close', v_new_price,
      'price', v_new_price,
      'isBullish', false,
      'changePct', ROUND(((v_new_price - v_stock.current_price) / v_stock.current_price) * 100.0, 2)
    );

    UPDATE public.stocks
    SET
      previous_price = current_price,
      current_price = v_new_price,
      pending_shock = NULL,
      pending_shock_at = NULL,
      price_history = CASE
        WHEN price_history IS NULL OR jsonb_array_length(price_history) = 0 THEN jsonb_build_array(v_candle)
        WHEN jsonb_array_length(price_history) >= 100 THEN (price_history - 0) || v_candle
        ELSE price_history || v_candle
      END,
      updated_at = NOW()
    WHERE ticker = v_stock.ticker;
  END LOOP;

  -- 3. Crash Commodities (Gold & Silver)
  UPDATE public.commodities
  SET
    previous_price = current_price,
    current_price = ROUND((GREATEST(50.0, current_price * (1.0 - ((p_commodity_drop_pct / 100.0) * (0.90 + random() * 0.20)))))::NUMERIC, 2),
    updated_at = NOW()
  WHERE symbol IS NOT NULL;

  -- 4. Crash Mutual Funds NAV
  UPDATE public.mutual_funds
  SET
    nav = ROUND((GREATEST(10.0, nav * (1.0 - ((p_fund_drop_pct / 100.0) * (0.90 + random() * 0.20)))))::NUMERIC, 3),
    updated_at = NOW()
  WHERE id IS NOT NULL;

  -- 5. Arm Slow Post-Crash Recovery Ticks in event_config
  UPDATE public.event_config
  SET
    crash_recovery_ticks = GREATEST(10, COALESCE(p_recovery_ticks, 20)),
    updated_at = NOW()
  WHERE id = 'main';

  -- 6. Trigger Fast Refresh of Market Snapshot
  BEGIN
    PERFORM public.refresh_market_snapshot();
  EXCEPTION WHEN OTHERS THEN
    -- If snapshot materialized view or function is busy, ignore
    NULL;
  END;

  RETURN jsonb_build_object(
    'success', true,
    'news_id', v_news_id,
    'headline', p_headline,
    'stock_drop_pct', p_stock_drop_pct,
    'commodity_drop_pct', p_commodity_drop_pct,
    'fund_drop_pct', p_fund_drop_pct,
    'recovery_ticks_armed', GREATEST(10, COALESCE(p_recovery_ticks, 20)),
    'message', 'Black Swan market crash executed successfully across all assets. Slow V-shaped recovery armed.'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_trigger_market_crash(TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, INT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_trigger_market_crash(TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, INT) TO authenticated;


-- 6. UPDATE execute_market_cycle() WITH SLOW POST-CRASH RECOVERY CURVE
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
BEGIN
  PERFORM pg_advisory_xact_lock(98234101);

  SELECT is_active, is_paused, crash_recovery_ticks, updated_at INTO v_cfg
  FROM public.event_config
  WHERE id = 'main'
  FOR UPDATE;

  IF NOT FOUND OR v_cfg.is_active IS FALSE OR v_cfg.is_paused IS TRUE THEN
    RETURN jsonb_build_object('success', false, 'reason', 'market_closed_or_paused');
  END IF;

  v_now_ms := (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT;
  v_last_tick_ms := COALESCE((EXTRACT(EPOCH FROM v_cfg.updated_at) * 1000)::BIGINT, 0);

  IF (v_now_ms - v_last_tick_ms) < 25000 THEN
    RETURN jsonb_build_object('success', false, 'reason', 'cooldown_active', 'remaining_ms', 25000 - (v_now_ms - v_last_tick_ms));
  END IF;

  -- Check if crash recovery is active
  IF COALESCE(v_cfg.crash_recovery_ticks, 0) > 0 THEN
    v_recovery_active := TRUE;
    -- Decrement recovery ticks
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

  -- Process all 30 stocks
  FOR v_stock IN SELECT * FROM public.stocks LOOP
    v_net_flow := COALESCE(v_stock.buy_volume, 0) - COALESCE(v_stock.sell_volume, 0);
    v_effective_price := GREATEST(100.0, LEAST(1000.0, v_stock.current_price));
    v_market_depth := v_effective_price * COALESCE(v_stock.liquidity_factor, 300000.0);
    v_raw_ratio := v_net_flow / v_market_depth;

    v_impact := 0.05 * (v_raw_ratio / (1.0 + ABS(v_raw_ratio / 0.025)));
    
    -- Dynamic realistic volatility (±1.2%)
    v_jitter := (random() - 0.5) * 2.0 * 0.012;

    -- If recovery is active, inject positive upward drift (+0.4% to +1.1%)
    IF v_recovery_active THEN
      v_recovery_drift := random() * 0.007 + 0.004;
    ELSE
      v_recovery_drift := 0.0;
    END IF;

    v_shock_at := v_stock.pending_shock_at;
    v_shock_impact := 0.0;
    v_clear_shock := FALSE;

    -- Standard scheduled shock check
    IF v_stock.pending_shock IS NOT NULL AND v_shock_at IS NOT NULL AND v_shock_at > 1 THEN
      IF v_now_ms >= v_shock_at THEN
        v_shock_impact := v_stock.pending_shock / 100.0;
        v_clear_shock := TRUE;
      END IF;
    END IF;

    v_new_price := ROUND((GREATEST(1.0, v_stock.current_price * (1.0 + v_impact + v_jitter + v_recovery_drift + v_shock_impact)))::NUMERIC, 2);

    -- Realistic candle wicks
    v_candle_high := ROUND((GREATEST(v_stock.current_price, v_new_price) * (1.0 + random() * 0.007 + 0.002))::NUMERIC, 2);
    v_candle_low := ROUND((LEAST(v_stock.current_price, v_new_price) * (1.0 - (random() * 0.007 + 0.002)))::NUMERIC, 2);

    v_candle := jsonb_build_object(
      'time', v_time_str,
      'open', v_stock.current_price,
      'high', v_candle_high,
      'low', v_candle_low,
      'close', v_new_price,
      'price', v_new_price,
      'isBullish', (v_new_price >= v_stock.current_price),
      'changePct', ROUND(((v_new_price - v_stock.current_price) / v_stock.current_price) * 100.0, 2)
    );

    UPDATE public.stocks
    SET
      previous_price = current_price,
      current_price = v_new_price,
      buy_volume = 0,
      sell_volume = 0,
      pending_shock = CASE WHEN v_clear_shock THEN NULL ELSE pending_shock END,
      pending_shock_at = CASE WHEN v_clear_shock THEN NULL ELSE pending_shock_at END,
      price_history = CASE
        WHEN price_history IS NULL OR jsonb_array_length(price_history) = 0 THEN jsonb_build_array(v_candle)
        WHEN jsonb_array_length(price_history) >= 100 THEN (price_history - 0) || v_candle
        ELSE price_history || v_candle
      END,
      updated_at = NOW()
    WHERE ticker = v_stock.ticker;
  END LOOP;

  -- If recovery is active, also gently lift commodities and mutual funds
  IF v_recovery_active THEN
    UPDATE public.commodities
    SET 
      current_price = ROUND(current_price * (1.0 + random() * 0.005 + 0.003), 2),
      updated_at = NOW();

    UPDATE public.mutual_funds
    SET
      nav = ROUND(nav * (1.0 + random() * 0.004 + 0.002), 2),
      updated_at = NOW();
  END IF;

  -- Refresh materialized snapshot view
  BEGIN
    PERFORM public.refresh_market_snapshot();
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;

  RETURN jsonb_build_object(
    'success', true,
    'stocks_updated', 30,
    'recovery_active', v_recovery_active,
    'remaining_recovery_ticks', GREATEST(0, COALESCE(v_cfg.crash_recovery_ticks, 0) - (CASE WHEN v_recovery_active THEN 1 ELSE 0 END))
  );
END;
$$;

REVOKE ALL ON FUNCTION public.execute_market_cycle() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.execute_market_cycle() TO anon, authenticated;
