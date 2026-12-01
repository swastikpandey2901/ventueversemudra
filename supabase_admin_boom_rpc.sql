-- ==============================================================================
-- ADMIN RPC: TRIGGER AI MARKET BOOM (INSTANT OR TIMED GRADUAL RALLY)
-- Mirrors admin_trigger_market_crash with optional p_duration_minutes:
--   - p_duration_minutes <= 0: Instant market-wide rally across stocks, metals, funds
--   - p_duration_minutes >  0: Gradual tick-by-tick AI Target Drift rally over N minutes
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.admin_trigger_market_boom(
  p_headline TEXT,
  p_body TEXT,
  p_stock_gain_pct NUMERIC DEFAULT 25.0,
  p_commodity_gain_pct NUMERIC DEFAULT 10.0,
  p_fund_gain_pct NUMERIC DEFAULT 8.0,
  p_duration_minutes INT DEFAULT 0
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
  v_gain_factor NUMERIC;
  v_new_price NUMERIC;
  v_candle_high NUMERIC;
  v_candle_low NUMERIC;
  v_candle JSONB;
  v_time_str TEXT;
  v_now_ms BIGINT := (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT;
  v_target_ms BIGINT;
  v_history JSONB;
BEGIN
  SELECT role INTO v_caller_role FROM public.profiles WHERE id = auth.uid();
  IF v_caller_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Unauthorized: Only administrators can trigger a market boom';
  END IF;

  SELECT COALESCE(ARRAY_AGG(ticker), '{}'::TEXT[]) INTO v_all_tickers FROM public.stocks;

  IF NULLIF(TRIM(COALESCE(p_headline, '')), '') IS NOT NULL THEN
    INSERT INTO public.news (
      headline, body, tickers, sentiment, shock_percent, ai_reasoning, engine, status, applied_at, created_at
    )
    VALUES (
      p_headline,
      COALESCE(p_body, ''),
      v_all_tickers,
      'positive',
      ABS(p_stock_gain_pct),
      CASE
        WHEN COALESCE(p_duration_minutes, 0) > 0 THEN
          'Admin triggered timed AI market boom over ' || p_duration_minutes || ' minutes.'
        ELSE
          'Admin triggered instant market-wide bull rally across all equities, commodities, and funds.'
      END,
      'ai_boom',
      'applied',
      v_now_ms,
      NOW()
    )
    RETURNING id INTO v_news_id;
  END IF;

  -- Clear any active crash recovery ticks since Boom overrides recovery
  UPDATE public.event_config
  SET crash_recovery_ticks = 0, updated_at = NOW()
  WHERE id = 'main';

  IF COALESCE(p_duration_minutes, 0) > 0 THEN
    -- Timed gradual rally via AI Target Drift (negative timestamp = target deadline ms)
    v_target_ms := v_now_ms + (p_duration_minutes::BIGINT * 60000);

    FOR v_stock IN SELECT * FROM public.stocks LOOP
      v_gain_factor := (ABS(p_stock_gain_pct) / 100.0) * (0.85 + (random() * 0.30));
      v_new_price := ROUND((GREATEST(1.0, v_stock.current_price * (1.0 + v_gain_factor)))::NUMERIC, 2);

      UPDATE public.stocks
      SET
        pending_shock = v_new_price,
        pending_shock_at = -v_target_ms,
        updated_at = NOW()
      WHERE ticker = v_stock.ticker;
    END LOOP;

    -- Lift commodities & funds moderately immediately
    UPDATE public.commodities
    SET
      previous_price = current_price,
      current_price = ROUND((GREATEST(10.0, current_price * (1.0 + ((ABS(p_commodity_gain_pct) / 100.0) * (0.90 + random() * 0.20)))))::NUMERIC, 2),
      updated_at = NOW()
    WHERE symbol IS NOT NULL;

    UPDATE public.mutual_funds
    SET
      nav = ROUND((GREATEST(1.0, nav * (1.0 + ((ABS(p_fund_gain_pct) / 100.0) * (0.90 + random() * 0.20)))))::NUMERIC, 3),
      updated_at = NOW()
    WHERE id IS NOT NULL;
  ELSE
    -- Instant Market Boom across all 30 stocks, commodities, and mutual funds
    v_time_str := TO_CHAR(NOW(), 'HH12:MI am');

    FOR v_stock IN SELECT * FROM public.stocks LOOP
      v_gain_factor := (ABS(p_stock_gain_pct) / 100.0) * (0.85 + (random() * 0.30));
      v_new_price := ROUND((GREATEST(1.0, v_stock.current_price * (1.0 + v_gain_factor)))::NUMERIC, 2);
      v_candle_high := ROUND((v_new_price * 1.005)::NUMERIC, 2);
      v_candle_low := ROUND((LEAST(v_stock.current_price, v_new_price) * 0.998)::NUMERIC, 2);

      v_candle := jsonb_build_object(
        'price', v_new_price,
        'timestamp', v_now_ms,
        'time', v_time_str,
        'open', v_stock.current_price,
        'high', v_candle_high,
        'low', v_candle_low,
        'close', v_new_price,
        'isBullish', true,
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
        pending_shock = NULL,
        pending_shock_at = NULL,
        price_history = v_history,
        updated_at = NOW()
      WHERE ticker = v_stock.ticker;
    END LOOP;

    UPDATE public.commodities
    SET
      previous_price = current_price,
      current_price = ROUND((GREATEST(10.0, current_price * (1.0 + ((ABS(p_commodity_gain_pct) / 100.0) * (0.90 + random() * 0.20)))))::NUMERIC, 2),
      updated_at = NOW()
    WHERE symbol IS NOT NULL;

    UPDATE public.mutual_funds
    SET
      nav = ROUND((GREATEST(1.0, nav * (1.0 + ((ABS(p_fund_gain_pct) / 100.0) * (0.90 + random() * 0.20)))))::NUMERIC, 3),
      updated_at = NOW()
    WHERE id IS NOT NULL;

    PERFORM public.refresh_market_snapshot();
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'news_id', v_news_id,
    'headline', p_headline,
    'duration_minutes', COALESCE(p_duration_minutes, 0),
    'mode', CASE WHEN COALESCE(p_duration_minutes, 0) > 0 THEN 'timed_rally' ELSE 'instant_boom' END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_trigger_market_boom(TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, INT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_trigger_market_boom(TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, INT) TO authenticated;

-- Also allow admin_trigger_market_crash to run silently without a headline
CREATE OR REPLACE FUNCTION public.admin_trigger_market_crash(
  p_headline TEXT DEFAULT '',
  p_body TEXT DEFAULT '',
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
  v_now_ms BIGINT := (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT;
  v_history JSONB;
BEGIN
  SELECT role INTO v_caller_role FROM public.profiles WHERE id = auth.uid();
  IF v_caller_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Unauthorized: Only administrators can trigger a market crash';
  END IF;

  SELECT COALESCE(ARRAY_AGG(ticker), '{}'::TEXT[]) INTO v_all_tickers FROM public.stocks;

  IF NULLIF(TRIM(COALESCE(p_headline, '')), '') IS NOT NULL THEN
    INSERT INTO public.news (headline, body, tickers, sentiment, shock_percent, ai_reasoning, engine, status, applied_at, created_at)
    VALUES (p_headline, COALESCE(p_body, ''), v_all_tickers, 'negative', -ABS(p_stock_drop_pct), 'Admin triggered Black Swan market crash across all equities, commodities, and funds.', 'ai_crash', 'applied', v_now_ms, NOW())
    RETURNING id INTO v_news_id;
  END IF;

  v_time_str := TO_CHAR(NOW(), 'HH12:MI am');

  FOR v_stock IN SELECT * FROM public.stocks LOOP
    v_drop_factor := (p_stock_drop_pct / 100.0) * (0.85 + (random() * 0.30));
    v_new_price := ROUND((GREATEST(1.0, v_stock.current_price * (1.0 - v_drop_factor)))::NUMERIC, 2);
    v_candle_high := ROUND((GREATEST(v_stock.current_price, v_new_price) * 1.002)::NUMERIC, 2);
    v_candle_low := ROUND((v_new_price * 0.995)::NUMERIC, 2);
    v_candle := jsonb_build_object(
      'price', v_new_price,
      'timestamp', v_now_ms,
      'time', v_time_str,
      'open', v_stock.current_price,
      'high', v_candle_high,
      'low', v_candle_low,
      'close', v_new_price,
      'isBullish', false,
      'changePct', CASE WHEN v_stock.current_price > 0 THEN ROUND((((v_new_price - v_stock.current_price) / v_stock.current_price) * 100.0)::NUMERIC, 2) ELSE 0 END
    );

    v_history := COALESCE(v_stock.price_history, '[]'::jsonb);
    IF jsonb_array_length(v_history) >= 100 THEN
      v_history := v_history - 0;
    END IF;
    v_history := v_history || jsonb_build_array(v_candle);

    UPDATE public.stocks
    SET previous_price = current_price, current_price = v_new_price, pending_shock = NULL, pending_shock_at = NULL, price_history = v_history, updated_at = NOW()
    WHERE ticker = v_stock.ticker;
  END LOOP;

  UPDATE public.commodities
  SET previous_price = current_price, current_price = ROUND((GREATEST(50.0, current_price * (1.0 - ((p_commodity_drop_pct / 100.0) * (0.90 + random() * 0.20)))))::NUMERIC, 2), updated_at = NOW()
  WHERE symbol IS NOT NULL;

  UPDATE public.mutual_funds
  SET nav = ROUND((GREATEST(10.0, nav * (1.0 - ((p_fund_drop_pct / 100.0) * (0.90 + random() * 0.20)))))::NUMERIC, 3), updated_at = NOW()
  WHERE id IS NOT NULL;

  UPDATE public.event_config
  SET crash_recovery_ticks = GREATEST(10, COALESCE(p_recovery_ticks, 20)), updated_at = NOW()
  WHERE id = 'main';

  PERFORM public.refresh_market_snapshot();

  RETURN jsonb_build_object('success', true, 'news_id', v_news_id, 'headline', p_headline, 'recovery_ticks_armed', GREATEST(10, COALESCE(p_recovery_ticks, 20)));
END;
$$;

NOTIFY pgrst, 'reload schema';
