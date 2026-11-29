-- ==============================================================================
-- MUDRA TRADING ARENA - MARKET SNAPSHOT ARCHITECTURE (VERSION 3)
-- Status: NOT RUN (Awaiting user review)
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. CREATE SINGLE-ROW market_snapshot TABLE
-- Exactly 1 row in the entire table (id = 1).
-- Realtime fires exactly 1 event per market tick across all 30 stocks.
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.market_snapshot (
  id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  prices JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Enable RLS
ALTER TABLE public.market_snapshot ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public read market_snapshot" ON public.market_snapshot;
CREATE POLICY "Public read market_snapshot"
ON public.market_snapshot FOR SELECT
TO public
USING (true);

-- Revoke all direct writes from client roles
REVOKE INSERT, UPDATE, DELETE ON public.market_snapshot FROM anon, authenticated;
GRANT SELECT ON public.market_snapshot TO anon, authenticated;

-- ------------------------------------------------------------------------------
-- 2. REFRESH FUNCTION: refresh_market_snapshot()
-- Rebuilds all 30 stock prices & last 20 sparklines into ONE JSON object in 1 UPDATE
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.refresh_market_snapshot()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_prices JSONB;
BEGIN
  -- Aggregate all 30 stocks into one single JSON object:
  -- ticker -> { "p": current_price, "prev": previous_price, "s": [last 20 prices, oldest first] }
  SELECT jsonb_object_agg(
    s.ticker,
    jsonb_build_object(
      'p', s.current_price,
      'prev', s.previous_price,
      's', COALESCE(
        (
          SELECT jsonb_agg(val)
          FROM (
            SELECT elem->'price' AS val
            FROM (
              SELECT elem, idx
              FROM jsonb_array_elements(s.price_history) WITH ORDINALITY AS arr(elem, idx)
              ORDER BY idx DESC
              LIMIT 20
            ) recent
            ORDER BY idx ASC
          ) chron
        ),
        jsonb_build_array(s.current_price)
      )
    )
  )
  INTO v_prices
  FROM public.stocks s;

  -- Upsert single row id = 1
  INSERT INTO public.market_snapshot (id, prices, updated_at)
  VALUES (1, COALESCE(v_prices, '{}'::jsonb), NOW())
  ON CONFLICT (id) DO UPDATE SET
    prices = EXCLUDED.prices,
    updated_at = NOW();

  RETURN v_prices;
END;
$$;

GRANT EXECUTE ON FUNCTION public.refresh_market_snapshot TO authenticated;

-- Initial execution to populate snapshot immediately
SELECT public.refresh_market_snapshot();

-- ------------------------------------------------------------------------------
-- 3. INTEGRATE refresh_market_snapshot() INTO execute_market_cycle()
-- Calls refresh ONCE at the end of the tick.
-- NO TRIGGERS ON STOCKS! Trades updating buy_volume/sell_volume never fire this!
-- ------------------------------------------------------------------------------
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
  v_new_price NUMERIC;
  v_shock_at BIGINT;
  v_shock_impact NUMERIC := 0.0;
  v_clear_shock BOOLEAN := FALSE;
  v_candle_high NUMERIC;
  v_candle_low NUMERIC;
  v_history JSONB;
BEGIN
  -- 1. Advisory transaction lock to prevent simultaneous execution
  PERFORM pg_advisory_xact_lock(98234101);

  -- 2. Lock event_config and check state
  SELECT is_active, is_paused, updated_at INTO v_cfg
  FROM public.event_config
  WHERE id = 'main'
  FOR UPDATE;

  IF NOT FOUND OR v_cfg.is_active IS FALSE OR v_cfg.is_paused IS TRUE THEN
    RETURN jsonb_build_object('success', false, 'reason', 'market_closed_or_paused');
  END IF;

  v_now_ms := (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT;
  v_last_tick_ms := COALESCE((EXTRACT(EPOCH FROM v_cfg.updated_at) * 1000)::BIGINT, 0);

  -- 25-second cooldown
  IF (v_now_ms - v_last_tick_ms) < 25000 THEN
    RETURN jsonb_build_object('success', false, 'reason', 'cooldown_active', 'remaining_ms', 25000 - (v_now_ms - v_last_tick_ms));
  END IF;

  -- Update timestamp in event_config
  UPDATE public.event_config
  SET updated_at = NOW()
  WHERE id = 'main';

  -- 3. Cycle all stocks
  FOR v_stock IN SELECT * FROM public.stocks LOOP
    v_net_flow := COALESCE(v_stock.buy_volume, 0) - COALESCE(v_stock.sell_volume, 0);
    v_effective_price := GREATEST(100.0, LEAST(1000.0, v_stock.current_price));
    v_market_depth := v_effective_price * COALESCE(v_stock.liquidity_factor, 300000.0);
    v_raw_ratio := v_net_flow / v_market_depth;

    -- Tanh-smooth impact: max 4% movement from order flow
    v_impact := 0.04 * (v_raw_ratio / (1.0 + ABS(v_raw_ratio / 0.025)));
    -- Random micro-jitter: ±0.2%
    v_jitter := (random() - 0.5) * 2.0 * 0.002;

    -- Check pending news shock
    v_shock_at := v_stock.pending_shock_at;
    v_shock_impact := 0.0;
    v_clear_shock := FALSE;

    IF v_stock.pending_shock IS NOT NULL AND v_shock_at IS NOT NULL AND v_shock_at > 1 THEN
      IF v_now_ms >= v_shock_at THEN
        v_shock_impact := v_stock.pending_shock / 100.0;
        v_clear_shock := TRUE;
      END IF;
    END IF;

    v_new_price := ROUND(GREATEST(1.0, v_stock.current_price * (1.0 + v_impact + v_jitter + v_shock_impact)), 2);

    -- Candle calculation
    v_candle_high := ROUND(GREATEST(v_stock.current_price, v_new_price) * (1.0 + ABS(v_jitter) * 0.5 + 0.001), 2);
    v_candle_low := ROUND(LEAST(v_stock.current_price, v_new_price) * (1.0 - (ABS(v_jitter) * 0.5 + 0.001)), 2);

    -- Append history up to 100 entries
    v_history := COALESCE(v_stock.price_history, '[]'::jsonb);
    IF jsonb_array_length(v_history) >= 100 THEN
      v_history := v_history - 0;
    END IF;

    v_history := v_history || jsonb_build_array(jsonb_build_object(
      'price', v_new_price,
      'timestamp', v_now_ms,
      'open', v_stock.current_price,
      'high', v_candle_high,
      'low', v_candle_low,
      'close', v_new_price
    ));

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

  -- 4. REBUILD MARKET SNAPSHOT IN ONE UPDATE (1 Realtime event for all 30 stocks)
  PERFORM public.refresh_market_snapshot();

  RETURN jsonb_build_object('success', true, 'timestamp', v_now_ms);
END;
$$;

-- ------------------------------------------------------------------------------
-- 4. INTEGRATE refresh_market_snapshot() INTO admin_set_stock_price()
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_set_stock_price(p_ticker TEXT, p_price NUMERIC)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role TEXT;
  v_old_price NUMERIC;
BEGIN
  SELECT role INTO v_role FROM public.profiles WHERE id = auth.uid();
  IF v_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Access denied. Administrator privileges required.';
  END IF;

  IF p_price <= 0 THEN
    RAISE EXCEPTION 'Price must be greater than zero.';
  END IF;

  SELECT current_price INTO v_old_price FROM public.stocks WHERE ticker = p_ticker;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Stock ticker not found.';
  END IF;

  UPDATE public.stocks
  SET
    previous_price = v_old_price,
    current_price = ROUND(p_price, 2),
    buy_volume = 0,
    sell_volume = 0,
    updated_at = NOW()
  WHERE ticker = p_ticker;

  -- Rebuild market snapshot
  PERFORM public.refresh_market_snapshot();

  RETURN jsonb_build_object('success', true, 'ticker', p_ticker, 'new_price', p_price);
END;
$$;

-- ------------------------------------------------------------------------------
-- 5. ADMIN SECURE USER DIRECTORY RPC (For AdminPage)
-- Normal users get access denied; Admins get full user list
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_get_all_users()
RETURNS TABLE (
  id UUID,
  name TEXT,
  email TEXT,
  participant_id TEXT,
  cash NUMERIC,
  role TEXT,
  created_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role TEXT;
BEGIN
  SELECT role INTO v_caller_role FROM public.profiles WHERE id = auth.uid();
  IF v_caller_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Access denied. Administrator privileges required.';
  END IF;

  RETURN QUERY
  SELECT p.id, p.name, p.email, p.participant_id, p.cash, p.role, p.created_at
  FROM public.profiles p
  ORDER BY p.created_at DESC;
END;
$$;

GRANT EXECUTE ON FUNCTION public.admin_get_all_users TO authenticated;

-- ------------------------------------------------------------------------------
-- 6. REALTIME PUBLICATION: ONLY market_snapshot
-- Drops all other tables so Realtime sends exactly 1 message per cycle!
-- ------------------------------------------------------------------------------
DO $$
BEGIN
  -- Remove heavy tables from publication if present
  IF EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND tablename = 'stocks') THEN
    ALTER PUBLICATION supabase_realtime DROP TABLE public.stocks;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND tablename = 'stock_prices') THEN
    ALTER PUBLICATION supabase_realtime DROP TABLE public.stock_prices;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND tablename = 'profiles') THEN
    ALTER PUBLICATION supabase_realtime DROP TABLE public.profiles;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND tablename = 'holdings') THEN
    ALTER PUBLICATION supabase_realtime DROP TABLE public.holdings;
  END IF;

  -- Add ONLY market_snapshot to publication
  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND tablename = 'market_snapshot') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.market_snapshot;
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 7. TOP 20 + OWN RANK PUBLIC LEADERBOARD RPC
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_public_leaderboard()
RETURNS TABLE (
  rank BIGINT,
  participant_id TEXT,
  name TEXT,
  net_worth NUMERIC
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH ranked_leaderboard AS (
    SELECT
      ROW_NUMBER() OVER (ORDER BY (p.cash + COALESCE(h.stock_val, 0)) DESC) AS rank,
      p.id AS user_id,
      p.participant_id,
      p.name,
      ROUND((p.cash + COALESCE(h.stock_val, 0)), 2) AS net_worth
    FROM public.profiles p
    LEFT JOIN (
      SELECT 
        user_id,
        SUM(quantity * s.current_price) AS stock_val
      FROM public.holdings h
      JOIN public.stocks s ON s.ticker = h.ticker
      WHERE h.quantity > 0
      GROUP BY user_id
    ) h ON h.user_id = p.id
    WHERE p.role IS DISTINCT FROM 'admin'
      AND LOWER(p.email) NOT IN ('adarshgod@mudra.internal', 'swastikgod@mudra.internal', 'harshagodess@mudra.internal')
      AND LOWER(p.participant_id) NOT IN ('adarshgod', 'swastikgod', 'harshagodess')
  )
  SELECT rank, participant_id, name, net_worth
  FROM ranked_leaderboard
  WHERE rank <= 20
     OR user_id = auth.uid()
  ORDER BY rank ASC;
$$;

GRANT EXECUTE ON FUNCTION public.get_public_leaderboard TO public, authenticated;

-- ==============================================================================
-- ROLLBACK SECTION (Run ONLY if you want to revert to original publication)
-- ==============================================================================
/*
ALTER PUBLICATION supabase_realtime DROP TABLE public.market_snapshot;
ALTER PUBLICATION supabase_realtime ADD TABLE public.stocks;
DROP FUNCTION IF EXISTS public.refresh_market_snapshot();
DROP TABLE IF EXISTS public.market_snapshot;
*/
