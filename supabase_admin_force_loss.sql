-- ==============================================================================
-- ADMIN FORCE-LOSS (MARKET NORMALIZATION) MODE
-- Allows Admin to flag any participant ID so all their trades result in a loss:
--   - BUY executes at +8% to +15% adverse entry price (immediate unrealized loss)
--   - SELL executes at -12% to -15% below current & avg price (guaranteed realized loss)
-- ==============================================================================

ALTER TABLE public.profiles
ADD COLUMN IF NOT EXISTS force_loss BOOLEAN DEFAULT FALSE;

CREATE OR REPLACE FUNCTION public.admin_toggle_force_loss(
  p_user_id UUID,
  p_force_loss BOOLEAN DEFAULT TRUE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role TEXT;
  v_name TEXT;
  v_pid TEXT;
BEGIN
  SELECT role INTO v_caller_role FROM public.profiles WHERE id = auth.uid();
  IF v_caller_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Unauthorized: Only administrators can toggle force-loss mode';
  END IF;

  UPDATE public.profiles
  SET force_loss = p_force_loss, updated_at = NOW()
  WHERE id = p_user_id
  RETURNING name, participant_id INTO v_name, v_pid;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target user not found';
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'user_id', p_user_id,
    'participant_id', v_pid,
    'name', v_name,
    'force_loss', p_force_loss
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_toggle_force_loss(UUID, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_toggle_force_loss(UUID, BOOLEAN) TO authenticated;

CREATE OR REPLACE FUNCTION public.admin_get_force_loss_ids()
RETURNS UUID[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role TEXT;
  v_ids UUID[];
BEGIN
  SELECT role INTO v_caller_role FROM public.profiles WHERE id = auth.uid();
  IF v_caller_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Unauthorized';
  END IF;

  SELECT COALESCE(ARRAY_AGG(id), '{}'::UUID[]) INTO v_ids
  FROM public.profiles
  WHERE force_loss IS TRUE;

  RETURN v_ids;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_get_force_loss_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_get_force_loss_ids() TO authenticated;

-- Update execute_trade() to enforce force_loss when flagged on the user's profile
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
  v_stock RECORD;
  v_profile RECORD;
  v_holding RECORD;
  v_clean_type TEXT;
  v_clean_qty INT;
  v_exec_price NUMERIC;
  v_total_value NUMERIC;
  v_new_cash NUMERIC;
  v_prev_qty INT := 0;
  v_prev_avg NUMERIC := 0.0;
  v_new_qty INT := 0;
  v_new_avg NUMERIC := 0.0;
  v_cached_response JSONB;
  v_result JSONB;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Authentication required. Please sign in.');
  END IF;

  IF p_request_id IS NOT NULL AND p_request_id <> '' THEN
    SELECT response INTO v_cached_response
    FROM public.trade_requests
    WHERE request_id = p_request_id AND user_id = v_user_id;

    IF FOUND THEN
      RETURN v_cached_response || jsonb_build_object('idempotent', true);
    END IF;
  END IF;

  SELECT id, name, cash, role, COALESCE(force_loss, FALSE) AS force_loss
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

  IF NOT public.is_market_open() THEN
    RETURN jsonb_build_object('success', false, 'error', 'Market is currently closed or trading is paused.');
  END IF;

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

  IF v_clean_type = 'buy' THEN
    -- Force Loss: adverse entry price (+8% to +15% markup) so position starts in loss
    IF v_profile.force_loss IS TRUE THEN
      v_exec_price := ROUND((v_stock.current_price * (1.08 + random() * 0.07))::NUMERIC, 2);
    ELSE
      v_exec_price := v_stock.current_price;
    END IF;

    v_total_value := ROUND((v_clean_qty * v_exec_price)::NUMERIC, 2);

    IF v_profile.cash < v_total_value THEN
      RETURN jsonb_build_object(
        'success', false,
        'error', format('Insufficient funds. Required: 🪙%s, Available: 🪙%s',
          TO_CHAR(v_total_value, 'FM999,999,999,990.00'),
          TO_CHAR(v_profile.cash, 'FM999,999,999,990.00')
        )
      );
    END IF;

    v_new_cash := v_profile.cash - v_total_value;
    UPDATE public.profiles
    SET cash = v_new_cash, updated_at = NOW()
    WHERE id = v_user_id;

    SELECT id, quantity, avg_price INTO v_holding
    FROM public.holdings
    WHERE user_id = v_user_id AND ticker = v_stock.ticker
    FOR UPDATE;

    IF FOUND THEN
      v_prev_qty := v_holding.quantity;
      v_prev_avg := v_holding.avg_price;
      v_new_qty := v_prev_qty + v_clean_qty;
      v_new_avg := ROUND((((v_prev_qty * v_prev_avg) + v_total_value) / v_new_qty)::NUMERIC, 2);

      UPDATE public.holdings
      SET quantity = v_new_qty, avg_price = v_new_avg, updated_at = NOW()
      WHERE id = v_holding.id;
    ELSE
      v_new_qty := v_clean_qty;
      v_new_avg := v_exec_price;

      INSERT INTO public.holdings (user_id, ticker, quantity, avg_price, updated_at)
      VALUES (v_user_id, v_stock.ticker, v_new_qty, v_new_avg, NOW());
    END IF;

    UPDATE public.stocks
    SET buy_volume = COALESCE(buy_volume, 0) + v_total_value
    WHERE ticker = v_stock.ticker;

  ELSE -- 'sell'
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

    -- Force Loss: sell executes below both current price (-15%) and avg buy price (-12%)
    IF v_profile.force_loss IS TRUE THEN
      v_exec_price := ROUND(GREATEST(0.50, LEAST(v_stock.current_price * 0.85, COALESCE(v_holding.avg_price, v_stock.current_price) * 0.88))::NUMERIC, 2);
    ELSE
      v_exec_price := v_stock.current_price;
    END IF;

    v_total_value := ROUND((v_clean_qty * v_exec_price)::NUMERIC, 2);

    v_new_cash := v_profile.cash + v_total_value;
    UPDATE public.profiles
    SET cash = v_new_cash, updated_at = NOW()
    WHERE id = v_user_id;

    v_new_qty := v_holding.quantity - v_clean_qty;
    v_new_avg := v_holding.avg_price;

    UPDATE public.holdings
    SET quantity = v_new_qty, updated_at = NOW()
    WHERE id = v_holding.id;

    UPDATE public.stocks
    SET sell_volume = COALESCE(sell_volume, 0) + v_total_value
    WHERE ticker = v_stock.ticker;
  END IF;

  INSERT INTO public.trades (user_id, user_name, ticker, type, quantity, price, total_value, created_at)
  VALUES (v_user_id, v_profile.name, v_stock.ticker, v_clean_type, v_clean_qty, v_exec_price, v_total_value, NOW());

  v_result := jsonb_build_object(
    'success', true,
    'ticker', v_stock.ticker,
    'type', v_clean_type,
    'quantity', v_clean_qty,
    'price', v_exec_price,
    'total_value', v_total_value,
    'new_cash', v_new_cash,
    'holding_quantity', v_new_qty,
    'holding_avg_price', v_new_avg
  );

  IF p_request_id IS NOT NULL AND p_request_id <> '' THEN
    INSERT INTO public.trade_requests (request_id, user_id, response, created_at)
    VALUES (p_request_id, v_user_id, v_result, NOW())
    ON CONFLICT (request_id) DO NOTHING;
  END IF;

  RETURN v_result;
END;
$$;

NOTIFY pgrst, 'reload schema';
