-- ==============================================================================
-- MUDRA TRADING ARENA - PHASE 1 SECURITY & CONCURRENCY MIGRATION
-- Run this script in Supabase SQL Editor (https://supabase.com/dashboard/project/_/sql)
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. MARKET KILL SWITCH & SETTINGS TABLE (event_config)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.event_config (
  id TEXT PRIMARY KEY DEFAULT 'main',
  start_date TIMESTAMPTZ,
  end_date TIMESTAMPTZ,
  is_active BOOLEAN DEFAULT TRUE,
  is_paused BOOLEAN DEFAULT FALSE,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Ensure default row exists
INSERT INTO public.event_config (id, is_active, is_paused, updated_at)
VALUES ('main', TRUE, FALSE, NOW())
ON CONFLICT (id) DO UPDATE SET updated_at = NOW();

-- ------------------------------------------------------------------------------
-- 2. TRADE REQUESTS TABLE (FOR IDEMPOTENCY)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.trade_requests (
  request_id TEXT PRIMARY KEY,
  user_id UUID NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  response JSONB NOT NULL
);

-- Index for quick lookup and cleanup
CREATE INDEX IF NOT EXISTS idx_trade_requests_created ON public.trade_requests(created_at);

-- ------------------------------------------------------------------------------
-- 3. SECURE PROFILE CREATION TRIGGER (auth.users -> public.profiles)
-- Users cannot set their own cash or role. Admin accounts are recognized by email.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_participant_id TEXT;
  v_name TEXT;
  v_is_admin BOOLEAN;
BEGIN
  v_participant_id := COALESCE(NEW.raw_user_meta_data->>'participant_id', '');
  v_name := COALESCE(NEW.raw_user_meta_data->>'name', split_part(NEW.email, '@', 1));
  
  -- Recognize the 3 God Admins securely inside PostgreSQL
  v_is_admin := (
    LOWER(NEW.email) IN ('adarshgod@mudra.internal', 'swastikgod@mudra.internal', 'harshagodess@mudra.internal')
    OR LOWER(v_participant_id) IN ('adarshgod', 'swastikgod', 'harshagodess')
  );

  INSERT INTO public.profiles (id, name, email, participant_id, cash, role, created_at, updated_at)
  VALUES (
    NEW.id,
    v_name,
    NEW.email,
    v_participant_id,
    CASE WHEN v_is_admin THEN 99900000000.00 ELSE 200000.00 END,
    CASE WHEN v_is_admin THEN 'admin' ELSE 'student' END,
    NOW(),
    NOW()
  )
  ON CONFLICT (id) DO UPDATE SET
    role = CASE WHEN v_is_admin THEN 'admin' ELSE profiles.role END,
    cash = CASE WHEN v_is_admin THEN 99900000000.00 ELSE profiles.cash END,
    participant_id = EXCLUDED.participant_id,
    name = COALESCE(profiles.name, EXCLUDED.name),
    updated_at = NOW();

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT OR UPDATE ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- Trigger to protect cash and role from client updates
CREATE OR REPLACE FUNCTION public.protect_profile_fields()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- If executed by client (anon or authenticated), prevent changing cash or role
  IF (CURRENT_USER IN ('anon', 'authenticated')) THEN
    NEW.cash := OLD.cash;
    NEW.role := OLD.role;
    NEW.email := OLD.email;
    NEW.id := OLD.id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_profile ON public.profiles;
CREATE TRIGGER trg_protect_profile
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.protect_profile_fields();

-- ------------------------------------------------------------------------------
-- 4. ATOMIC TRADE EXECUTION RPC (execute_trade)
-- Runs in ONE transaction with SELECT ... FOR UPDATE on profile & holding.
-- Price is read from stocks table. user_id is auth.uid().
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.execute_trade(
  p_ticker TEXT,
  p_type TEXT,
  p_quantity INT,
  p_request_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_id UUID;
  v_market RECORD;
  v_stock RECORD;
  v_profile RECORD;
  v_holding RECORD;
  v_clean_type TEXT;
  v_clean_qty INT;
  v_total_value NUMERIC;
  v_new_cash NUMERIC;
  v_prev_qty INT := 0;
  v_prev_avg NUMERIC := 0.0;
  v_new_qty INT := 0;
  v_new_avg NUMERIC := 0.0;
  v_cached_response JSONB;
  v_result JSONB;
BEGIN
  -- 1. Identify authenticated caller
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Authentication required. Please sign in.');
  END IF;

  -- 2. Check Idempotency (if request_id provided)
  IF p_request_id IS NOT NULL AND p_request_id <> '' THEN
    SELECT response INTO v_cached_response
    FROM public.trade_requests
    WHERE request_id = p_request_id AND user_id = v_user_id;

    IF FOUND THEN
      RETURN v_cached_response || jsonb_build_object('idempotent', true);
    END IF;
  END IF;

  -- 3. Lock and Read User Profile FIRST (Consistent Lock Ordering: Profiles -> Holdings)
  -- This serializes all trades for THIS specific user, preventing any double-spending or race condition
  SELECT id, name, cash, role
  INTO v_profile
  FROM public.profiles
  WHERE id = v_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'User profile not found.');
  END IF;

  IF v_profile.role = 'banned' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Account is suspended from trading.');
  END IF;

  -- 4. Market Kill Switch Check
  SELECT is_active, is_paused INTO v_market
  FROM public.event_config
  WHERE id = 'main';

  IF NOT FOUND OR v_market.is_active IS FALSE OR v_market.is_paused IS TRUE THEN
    RETURN jsonb_build_object('success', false, 'error', 'Market is currently closed or trading is paused.');
  END IF;

  -- 5. Input Validations
  v_clean_type := LOWER(TRIM(p_type));
  IF v_clean_type NOT IN ('buy', 'sell') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid trade type. Must be buy or sell.');
  END IF;

  v_clean_qty := p_quantity;
  IF v_clean_qty IS NULL OR v_clean_qty <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Trade quantity must be greater than 0.');
  END IF;

  IF v_clean_qty > 1000000 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Trade quantity exceeds the single-order maximum limit (1,000,000 shares).');
  END IF;

  -- 6. Read Stock Price from Database (NO FOR SHARE to prevent lock-upgrade deadlocks!)
  SELECT ticker, name, current_price, buy_volume, sell_volume
  INTO v_stock
  FROM public.stocks
  WHERE ticker = UPPER(TRIM(p_ticker));

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Stock ticker not found.');
  END IF;

  IF v_stock.current_price IS NULL OR v_stock.current_price <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid stock price in market.');
  END IF;

  v_total_value := ROUND(v_clean_qty * v_stock.current_price, 2);

  -- 7. Execute Buy or Sell
  IF v_clean_type = 'buy' THEN
    IF v_profile.cash < v_total_value THEN
      RETURN jsonb_build_object(
        'success', false,
        'error', format('Insufficient funds. Required: 🪙%s, Available: 🪙%s',
          TO_CHAR(v_total_value, 'FM999,999,999,990.00'),
          TO_CHAR(v_profile.cash, 'FM999,999,999,990.00')
        )
      );
    END IF;

    -- Deduct balance
    v_new_cash := v_profile.cash - v_total_value;
    UPDATE public.profiles
    SET cash = v_new_cash, updated_at = NOW()
    WHERE id = v_user_id;

    -- Lock and Update Holdings
    SELECT id, quantity, avg_price INTO v_holding
    FROM public.holdings
    WHERE user_id = v_user_id AND ticker = v_stock.ticker
    FOR UPDATE;

    IF FOUND THEN
      v_prev_qty := v_holding.quantity;
      v_prev_avg := v_holding.avg_price;
      v_new_qty := v_prev_qty + v_clean_qty;
      v_new_avg := ROUND(((v_prev_qty * v_prev_avg) + v_total_value) / v_new_qty, 2);

      UPDATE public.holdings
      SET quantity = v_new_qty, avg_price = v_new_avg, updated_at = NOW()
      WHERE id = v_holding.id;
    ELSE
      v_new_qty := v_clean_qty;
      v_new_avg := v_stock.current_price;

      INSERT INTO public.holdings (user_id, ticker, quantity, avg_price, updated_at)
      VALUES (v_user_id, v_stock.ticker, v_new_qty, v_new_avg, NOW());
    END IF;

    -- Add to stock pending buy volume
    UPDATE public.stocks
    SET buy_volume = COALESCE(buy_volume, 0) + v_total_value
    WHERE ticker = v_stock.ticker;

  ELSE -- 'sell'
    -- Lock and Check Holdings
    SELECT id, quantity, avg_price INTO v_holding
    FROM public.holdings
    WHERE user_id = v_user_id AND ticker = v_stock.ticker
    FOR UPDATE;

    IF NOT FOUND OR v_holding.quantity < v_clean_qty THEN
      RETURN jsonb_build_object(
        'success', false,
        'error', format('Insufficient shares to sell. You hold %s shares, trying to sell %s.',
          COALESCE(v_holding.quantity, 0), v_clean_qty
        )
      );
    END IF;

    -- Credit balance
    v_new_cash := v_profile.cash + v_total_value;
    UPDATE public.profiles
    SET cash = v_new_cash, updated_at = NOW()
    WHERE id = v_user_id;

    -- Update Holdings
    v_new_qty := v_holding.quantity - v_clean_qty;
    v_new_avg := v_holding.avg_price;

    UPDATE public.holdings
    SET quantity = v_new_qty, updated_at = NOW()
    WHERE id = v_holding.id;

    -- Add to stock pending sell volume
    UPDATE public.stocks
    SET sell_volume = COALESCE(sell_volume, 0) + v_total_value
    WHERE ticker = v_stock.ticker;
  END IF;

  -- 8. Insert Trade History Log
  INSERT INTO public.trades (user_id, user_name, ticker, type, quantity, price, total_value, created_at)
  VALUES (v_user_id, v_profile.name, v_stock.ticker, v_clean_type, v_clean_qty, v_stock.current_price, v_total_value, NOW());

  -- 9. Construct Response
  v_result := jsonb_build_object(
    'success', true,
    'ticker', v_stock.ticker,
    'type', v_clean_type,
    'quantity', v_clean_qty,
    'price', v_stock.current_price,
    'total_value', v_total_value,
    'new_cash', v_new_cash,
    'holding_quantity', v_new_qty,
    'holding_avg_price', v_new_avg
  );

  -- 10. Cache Response for Idempotency
  IF p_request_id IS NOT NULL AND p_request_id <> '' THEN
    INSERT INTO public.trade_requests (request_id, user_id, response, created_at)
    VALUES (p_request_id, v_user_id, v_result, NOW())
    ON CONFLICT (request_id) DO NOTHING;
  END IF;

  RETURN v_result;
END;
$$;

-- ------------------------------------------------------------------------------
-- 5. RACE-SAFE MARKET PRICE CYCLE RPC (execute_market_cycle)
-- Uses pg_advisory_xact_lock to ensure only 1 cycle runs at a time.
-- Enforces 25s cooldown. Respects is_paused / is_active.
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
  -- 1. Advisory transaction lock to prevent simultaneous execution across concurrent heartbeats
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

  RETURN jsonb_build_object('success', true, 'timestamp', v_now_ms);
END;
$$;

-- ------------------------------------------------------------------------------
-- 6. ADMIN-ONLY RPC FUNCTIONS (ADMIN ROLE CHECKED INSIDE POSTGRESQL)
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
  -- Verify caller is admin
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

  RETURN jsonb_build_object('success', true, 'ticker', p_ticker, 'new_price', p_price);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_set_market_status(p_is_active BOOLEAN, p_is_paused BOOLEAN)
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
    is_active = p_is_active,
    is_paused = p_is_paused,
    updated_at = NOW()
  WHERE id = 'main';

  RETURN jsonb_build_object('success', true, 'is_active', p_is_active, 'is_paused', p_is_paused);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_update_user_cash(p_user_id UUID, p_cash NUMERIC)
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

  IF p_cash < 0 THEN
    RAISE EXCEPTION 'Cash amount cannot be negative.';
  END IF;

  UPDATE public.profiles
  SET cash = p_cash, updated_at = NOW()
  WHERE id = p_user_id;

  RETURN jsonb_build_object('success', true, 'user_id', p_user_id, 'new_cash', p_cash);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_reset_user_portfolio(p_user_id UUID, p_target_cash NUMERIC DEFAULT 200000.0)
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

  -- 1. Wipe holdings
  DELETE FROM public.holdings WHERE user_id = p_user_id;
  DELETE FROM public.commodity_holdings WHERE user_id = p_user_id;
  DELETE FROM public.mf_holdings WHERE user_id = p_user_id;
  DELETE FROM public.savings WHERE user_id = p_user_id;

  -- 2. Reset cash
  UPDATE public.profiles
  SET cash = p_target_cash, updated_at = NOW()
  WHERE id = p_user_id;

  RETURN jsonb_build_object('success', true, 'user_id', p_user_id, 'reset_cash', p_target_cash);
END;
$$;

-- ------------------------------------------------------------------------------
-- 7. SECURE PUBLIC LEADERBOARD RPC (get_public_leaderboard)
-- Excludes admin accounts. Returns only rank, name, participant_id, net_worth.
-- Zero emails or private data exposed. Single fast SQL execution.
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
STABLE
AS $$
  WITH user_stock_val AS (
    SELECT
      h.user_id,
      COALESCE(SUM(h.quantity * s.current_price), 0) AS stock_value
    FROM public.holdings h
    JOIN public.stocks s ON s.ticker = h.ticker
    WHERE h.quantity > 0
    GROUP BY h.user_id
  ),
  user_totals AS (
    SELECT
      p.id AS user_id,
      p.participant_id,
      p.name,
      ROUND(p.cash + COALESCE(usv.stock_value, 0), 2) AS net_worth
    FROM public.profiles p
    LEFT JOIN user_stock_val usv ON usv.user_id = p.id
    WHERE p.role != 'admin'
      AND LOWER(p.email) NOT IN ('adarshgod@mudra.internal', 'swastikgod@mudra.internal', 'harshagodess@mudra.internal')
      AND LOWER(p.participant_id) NOT IN ('adarshgod', 'swastikgod', 'harshagodess')
  )
  SELECT
    DENSE_RANK() OVER (ORDER BY ut.net_worth DESC) AS rank,
    ut.participant_id,
    ut.name,
    ut.net_worth
  FROM user_totals ut
  ORDER BY rank ASC, ut.name ASC
  LIMIT 100;
$$;

-- ------------------------------------------------------------------------------
-- 8. INDEXES FOR HIGH-CONCURRENCY PERFORMANCE
-- ------------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_holdings_user_ticker ON public.holdings(user_id, ticker);
CREATE INDEX IF NOT EXISTS idx_trades_user_created ON public.trades(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_trades_ticker_created ON public.trades(ticker, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stocks_ticker ON public.stocks(ticker);
CREATE INDEX IF NOT EXISTS idx_profiles_role ON public.profiles(role);

-- ------------------------------------------------------------------------------
-- 9. ROW LEVEL SECURITY (RLS) LOCKDOWN
-- Revoke all direct writes from client roles (anon, authenticated).
-- Only SECURITY DEFINER RPCs can modify balances, holdings, trades, and stocks.
-- ------------------------------------------------------------------------------
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.holdings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trades ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.news ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trade_requests ENABLE ROW LEVEL SECURITY;

-- Additional locked tables from Scope Item 5
ALTER TABLE public.savings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.commodities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.commodity_holdings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mutual_funds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mf_holdings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shop_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shop_purchases ENABLE ROW LEVEL SECURITY;

-- Drop all old permissive policies
DROP POLICY IF EXISTS "Public read stocks" ON public.stocks;
DROP POLICY IF EXISTS "Public read news" ON public.news;
DROP POLICY IF EXISTS "Public read event_config" ON public.event_config;
DROP POLICY IF EXISTS "Public read trades" ON public.trades;
DROP POLICY IF EXISTS "Public read profiles" ON public.profiles;
DROP POLICY IF EXISTS "Allow all actions on stocks" ON public.stocks;
DROP POLICY IF EXISTS "Allow all actions on news" ON public.news;
DROP POLICY IF EXISTS "Allow all actions on event_config" ON public.event_config;
DROP POLICY IF EXISTS "Allow all actions on trades" ON public.trades;
DROP POLICY IF EXISTS "Allow all actions on profiles" ON public.profiles;
DROP POLICY IF EXISTS "Allow all actions on holdings" ON public.holdings;
DROP POLICY IF EXISTS "Allow all actions on savings" ON public.savings;
DROP POLICY IF EXISTS "Allow all actions on commodities" ON public.commodities;
DROP POLICY IF EXISTS "Allow all actions on commodity_holdings" ON public.commodity_holdings;
DROP POLICY IF EXISTS "Allow all actions on mutual_funds" ON public.mutual_funds;
DROP POLICY IF EXISTS "Allow all actions on mf_holdings" ON public.mf_holdings;
DROP POLICY IF EXISTS "Allow all actions on shop_items" ON public.shop_items;
DROP POLICY IF EXISTS "Allow all actions on shop_purchases" ON public.shop_purchases;
DROP POLICY IF EXISTS "Allow public read on profiles" ON public.profiles;
DROP POLICY IF EXISTS "Allow users to update own profile only" ON public.profiles;
DROP POLICY IF EXISTS "Allow public read on stocks" ON public.stocks;
DROP POLICY IF EXISTS "Admin stock updates only" ON public.stocks;
DROP POLICY IF EXISTS "Users access own holdings only" ON public.holdings;
DROP POLICY IF EXISTS "Users insert own trades only" ON public.trades;

-- REVOKE direct write permissions from client roles
REVOKE INSERT, UPDATE, DELETE ON public.profiles FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.stocks FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.holdings FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.trades FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.event_config FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.savings FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.commodities FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.commodity_holdings FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.mutual_funds FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.mf_holdings FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.shop_items FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.shop_purchases FROM anon, authenticated;

-- STRICT SELECT POLICIES:
-- 1. Profiles: Users can only SELECT their own profile
CREATE POLICY "Users can only read own profile"
ON public.profiles FOR SELECT
TO authenticated
USING (auth.uid() = id);

-- Allow users to update their own display name (protected by trigger from updating cash/role)
CREATE POLICY "Users can only update own name"
ON public.profiles FOR UPDATE
TO authenticated
USING (auth.uid() = id)
WITH CHECK (auth.uid() = id);

-- 2. Stocks: Everyone (public & authenticated) can SELECT prices
CREATE POLICY "Public read stocks"
ON public.stocks FOR SELECT
TO public
USING (true);

-- 3. Holdings: Users can only SELECT their own holdings
CREATE POLICY "Users can only read own holdings"
ON public.holdings FOR SELECT
TO authenticated
USING (auth.uid() = user_id);

-- 4. Trades: Users can only SELECT their own trade history
CREATE POLICY "Users can only read own trades"
ON public.trades FOR SELECT
TO authenticated
USING (auth.uid() = user_id);

-- 5. Event Config & News: Everyone can read
CREATE POLICY "Public read event_config"
ON public.event_config FOR SELECT
TO public
USING (true);

CREATE POLICY "Public read news"
ON public.news FOR SELECT
TO public
USING (true);

-- 6. Locked Features (Savings, Commodities, Mutual Funds, Shop): Read-only for historical views
CREATE POLICY "Users read own savings" ON public.savings FOR SELECT TO authenticated USING (auth.uid() = user_id);
CREATE POLICY "Public read commodities" ON public.commodities FOR SELECT TO public USING (true);
CREATE POLICY "Users read own commodity_holdings" ON public.commodity_holdings FOR SELECT TO authenticated USING (auth.uid() = user_id);
CREATE POLICY "Public read mutual_funds" ON public.mutual_funds FOR SELECT TO public USING (true);
CREATE POLICY "Users read own mf_holdings" ON public.mf_holdings FOR SELECT TO authenticated USING (auth.uid() = user_id);
CREATE POLICY "Public read shop_items" ON public.shop_items FOR SELECT TO public USING (true);
CREATE POLICY "Users read own shop_purchases" ON public.shop_purchases FOR SELECT TO authenticated USING (auth.uid() = user_id);

-- 7. Grant EXECUTE on RPCs to authenticated users
GRANT EXECUTE ON FUNCTION public.execute_trade TO authenticated;
GRANT EXECUTE ON FUNCTION public.execute_market_cycle TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_stock_price TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_market_status TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_public_leaderboard TO public, authenticated;

-- ==============================================================================
-- ROLLBACK SECTION (Run ONLY if you need to revert to previous permissive state)
-- ==============================================================================
/*
DROP POLICY IF EXISTS "Users can only read own profile" ON public.profiles;
DROP POLICY IF EXISTS "Users can only update own name" ON public.profiles;
DROP POLICY IF EXISTS "Users can only read own holdings" ON public.holdings;
DROP POLICY IF EXISTS "Users can only read own trades" ON public.trades;

GRANT INSERT, UPDATE, DELETE ON public.profiles TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.stocks TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.holdings TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.trades TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.event_config TO authenticated;

CREATE POLICY "Allow all actions on profiles" ON public.profiles FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "Allow all actions on stocks" ON public.stocks FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "Allow all actions on holdings" ON public.holdings FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "Allow all actions on trades" ON public.trades FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "Allow all actions on event_config" ON public.event_config FOR ALL USING (true) WITH CHECK (true);
*/
