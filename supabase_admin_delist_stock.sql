-- ==============================================================================
-- ADMIN RPC: DELIST (PERMANENTLY DELETE) A STOCK FROM THE MARKET
-- Settles open holdings at the stock's current price, deletes the stock row,
-- and refreshes market_snapshot immediately.
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.admin_delist_stock(
  p_ticker TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role TEXT;
  v_clean_ticker TEXT := UPPER(TRIM(COALESCE(p_ticker, '')));
  v_stock RECORD;
  v_settled_count INT := 0;
BEGIN
  SELECT role INTO v_caller_role FROM public.profiles WHERE id = auth.uid();
  IF v_caller_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Unauthorized: Only administrators can delist stocks';
  END IF;

  IF v_clean_ticker = '' THEN
    RAISE EXCEPTION 'Stock ticker is required.';
  END IF;

  SELECT ticker, name, current_price INTO v_stock
  FROM public.stocks
  WHERE ticker = v_clean_ticker
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Stock % not found.', v_clean_ticker;
  END IF;

  -- Settle open holdings at current_price so participants are refunded fairly
  WITH settled AS (
    UPDATE public.profiles p
    SET
      cash = p.cash + ROUND((h.quantity * COALESCE(v_stock.current_price, 0))::NUMERIC, 2),
      updated_at = NOW()
    FROM public.holdings h
    WHERE h.user_id = p.id
      AND h.ticker = v_stock.ticker
      AND h.quantity > 0
    RETURNING p.id
  )
  SELECT COUNT(*) INTO v_settled_count FROM settled;

  -- Delete stock (cascades holdings)
  DELETE FROM public.stocks WHERE ticker = v_stock.ticker;

  -- Refresh single-row market_snapshot so UI updates immediately
  PERFORM public.refresh_market_snapshot();

  RETURN jsonb_build_object(
    'success', true,
    'ticker', v_stock.ticker,
    'name', v_stock.name,
    'settled_holders', v_settled_count,
    'settled_price', v_stock.current_price
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_delist_stock(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_delist_stock(TEXT) TO authenticated;

NOTIFY pgrst, 'reload schema';
