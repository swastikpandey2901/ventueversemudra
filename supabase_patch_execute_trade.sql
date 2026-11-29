-- ==============================================================================
-- REFINED EXECUTE_TRADE (DEADLOCK-FREE & HIGH-CONCURRENCY SAFE)
-- Run this in Supabase SQL Editor
-- ==============================================================================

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

    -- Update stock pending buy volume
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

    -- Update stock pending sell volume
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
