-- ==============================================================================
-- MUDRA TRADING ARENA - EGRESS FIX VERSION 2 (ULTRA-LIGHT LIVE REALTIME)
-- Run this script in Supabase SQL Editor:
-- https://supabase.com/dashboard/project/iwxznhslzdyykpguefjm/sql/new
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. CREATE ULTRA-LIGHT stock_prices TABLE
-- Size per row: ~180 bytes (vs ~20,000 bytes on stocks table)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.stock_prices (
  ticker TEXT PRIMARY KEY REFERENCES public.stocks(ticker) ON DELETE CASCADE,
  current_price NUMERIC NOT NULL,
  previous_price NUMERIC,
  sparkline JSONB DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Enable Row Level Security
ALTER TABLE public.stock_prices ENABLE ROW LEVEL SECURITY;

-- Drop old policies if any exist
DROP POLICY IF EXISTS "Public read stock_prices" ON public.stock_prices;

-- Policy: Public read for everyone (anon + authenticated)
CREATE POLICY "Public read stock_prices"
ON public.stock_prices FOR SELECT
TO public
USING (true);

-- Revoke direct table mutations from client roles (only DB trigger updates it)
REVOKE INSERT, UPDATE, DELETE ON public.stock_prices FROM anon, authenticated;
GRANT SELECT ON public.stock_prices TO anon, authenticated;

-- ------------------------------------------------------------------------------
-- 2. AUTOMATIC SYNC TRIGGER (stocks -> stock_prices)
-- Triggers on every execute_market_cycle(), admin_set_stock_price(), and news shock
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sync_stock_prices()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_sparkline JSONB := '[]'::jsonb;
BEGIN
  -- Extract only the latest 20 price points as a compact array of numbers (~70 bytes)
  IF NEW.price_history IS NOT NULL AND jsonb_array_length(NEW.price_history) > 0 THEN
    SELECT COALESCE(jsonb_agg(elem->'price'), '[]'::jsonb)
    INTO v_sparkline
    FROM (
      SELECT elem
      FROM jsonb_array_elements(NEW.price_history) WITH ORDINALITY AS arr(elem, idx)
      ORDER BY idx DESC
      LIMIT 20
    ) sub;

    -- Reverse into chronological order
    SELECT COALESCE(jsonb_agg(val), '[]'::jsonb)
    INTO v_sparkline
    FROM (
      SELECT val
      FROM jsonb_array_elements(v_sparkline) WITH ORDINALITY AS arr(val, idx)
      ORDER BY idx DESC
    ) sub2;
  ELSE
    v_sparkline := jsonb_build_array(NEW.current_price);
  END IF;

  -- Upsert into stock_prices
  INSERT INTO public.stock_prices (ticker, current_price, previous_price, sparkline, updated_at)
  VALUES (
    NEW.ticker,
    NEW.current_price,
    NEW.previous_price,
    v_sparkline,
    NOW()
  )
  ON CONFLICT (ticker) DO UPDATE SET
    current_price = EXCLUDED.current_price,
    previous_price = EXCLUDED.previous_price,
    sparkline = EXCLUDED.sparkline,
    updated_at = NOW();

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_stock_prices ON public.stocks;
CREATE TRIGGER trg_sync_stock_prices
  AFTER INSERT OR UPDATE ON public.stocks
  FOR EACH ROW EXECUTE FUNCTION public.sync_stock_prices();

-- ------------------------------------------------------------------------------
-- 3. INITIAL DATA POPULATION (Fill stock_prices from stocks now)
-- ------------------------------------------------------------------------------
INSERT INTO public.stock_prices (ticker, current_price, previous_price, sparkline, updated_at)
SELECT 
  s.ticker,
  s.current_price,
  s.previous_price,
  COALESCE(
    (
      SELECT jsonb_agg(elem->'price')
      FROM (
        SELECT elem
        FROM jsonb_array_elements(s.price_history) WITH ORDINALITY AS arr(elem, idx)
        ORDER BY idx DESC
        LIMIT 20
      ) sub
    ),
    jsonb_build_array(s.current_price)
  ),
  NOW()
FROM public.stocks s
ON CONFLICT (ticker) DO UPDATE SET
  current_price = EXCLUDED.current_price,
  previous_price = EXCLUDED.previous_price,
  sparkline = EXCLUDED.sparkline,
  updated_at = NOW();

-- ------------------------------------------------------------------------------
-- 4. REALTIME PUBLICATION RECONFIGURATION
-- Drop heavy stocks table; add ultra-light stock_prices table
-- ------------------------------------------------------------------------------
DO $$
BEGIN
  -- Remove stocks table if currently in publication
  IF EXISTS (
    SELECT 1 FROM pg_publication_tables 
    WHERE pubname = 'supabase_realtime' AND tablename = 'stocks'
  ) THEN
    ALTER PUBLICATION supabase_realtime DROP TABLE public.stocks;
  END IF;

  -- Add stock_prices to publication
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables 
    WHERE pubname = 'supabase_realtime' AND tablename = 'stock_prices'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.stock_prices;
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 5. OPTIMIZED TOP 20 + OWN RANK LEADERBOARD RPC
-- Returns only Top 20 ranks + the logged-in user's own rank (max 21 rows)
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
ALTER PUBLICATION supabase_realtime DROP TABLE public.stock_prices;
ALTER PUBLICATION supabase_realtime ADD TABLE public.stocks;
DROP TRIGGER IF EXISTS trg_sync_stock_prices ON public.stocks;
DROP FUNCTION IF EXISTS public.sync_stock_prices();
DROP TABLE IF EXISTS public.stock_prices;
*/
