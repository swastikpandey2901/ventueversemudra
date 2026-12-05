-- ==============================================================================
-- FULL DATABASE SECURITY LOCKDOWN (RUN AFTER RESTORING BACKUP OR ANYTIME)
-- 1. Revokes ALL direct INSERT/UPDATE/DELETE from anon & authenticated on all tables
--    (except profiles(name, updated_at) on own row)
-- 2. Strips 'admin' role from any unauthorized account (only the 3 God Admins allowed)
-- 3. Purges any dex / venture.worse / unauthorized accounts & sessions
-- 4. Locks handle_new_user() strictly to MUDRA001-MUDRA200 + 3 admins
-- ==============================================================================

-- 1. Strip unauthorized admin roles (in case attacker promoted a backdoor account)
UPDATE public.profiles
SET role = 'student', updated_at = NOW()
WHERE role = 'admin'
  AND LOWER(COALESCE(email, '')) NOT IN (
    'swastikgod@mudra.internal',
    'adarshgod@mudra.internal',
    'harshagodess@mudra.internal'
  );

-- 2. Purge dex / venture.worse / unauthorized non-MUDRA001..200 accounts & their sessions
DO $$
DECLARE
  v_bad_ids UUID[];
BEGIN
  SELECT COALESCE(ARRAY_AGG(id), '{}'::UUID[]) INTO v_bad_ids
  FROM public.profiles
  WHERE LOWER(COALESCE(email, '')) NOT IN (
    'swastikgod@mudra.internal',
    'adarshgod@mudra.internal',
    'harshagodess@mudra.internal'
  )
  AND (
    email ILIKE '%dex%'
    OR email ILIKE '%venture.worse%'
    OR participant_id IS NULL
    OR participant_id !~ '^MUDRA(00[1-9]|0[1-9][0-9]|1[0-9]{2}|200)$'
  );

  IF ARRAY_LENGTH(v_bad_ids, 1) > 0 THEN
    DELETE FROM auth.sessions WHERE user_id = ANY(v_bad_ids);
    DELETE FROM public.trades WHERE user_id = ANY(v_bad_ids);
    DELETE FROM public.holdings WHERE user_id = ANY(v_bad_ids);
    DELETE FROM public.savings WHERE user_id = ANY(v_bad_ids);
    DELETE FROM public.commodity_holdings WHERE user_id = ANY(v_bad_ids);
    DELETE FROM public.mf_holdings WHERE user_id = ANY(v_bad_ids);
    DELETE FROM public.profiles WHERE id = ANY(v_bad_ids);
    DELETE FROM auth.users WHERE id = ANY(v_bad_ids);
  END IF;
END $$;

-- 3. Revoke ALL direct client writes on every financial & market table
REVOKE INSERT, UPDATE, DELETE ON public.profiles FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.holdings FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.trades FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.savings FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.stocks FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.commodities FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.commodity_holdings FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.mutual_funds FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.mf_holdings FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.event_config FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.market_snapshot FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.news FROM anon, authenticated;

-- Allow authenticated users ONLY to update their own display name
GRANT UPDATE (name, updated_at) ON public.profiles TO authenticated;

DROP POLICY IF EXISTS "Allow all actions on profiles" ON public.profiles;
DROP POLICY IF EXISTS "Users can only update own name" ON public.profiles;
CREATE POLICY "Users can only update own name"
ON public.profiles FOR UPDATE
TO authenticated
USING (id = auth.uid())
WITH CHECK (id = auth.uid());

-- Drop any legacy permissive "Allow all actions" policies if they still exist
DROP POLICY IF EXISTS "Allow all actions on holdings" ON public.holdings;
DROP POLICY IF EXISTS "Allow all actions on trades" ON public.trades;
DROP POLICY IF EXISTS "Allow all actions on savings" ON public.savings;
DROP POLICY IF EXISTS "Allow all actions on stocks" ON public.stocks;
DROP POLICY IF EXISTS "Allow all actions on commodities" ON public.commodities;
DROP POLICY IF EXISTS "Allow all actions on commodity_holdings" ON public.commodity_holdings;
DROP POLICY IF EXISTS "Allow all actions on mutual_funds" ON public.mutual_funds;
DROP POLICY IF EXISTS "Allow all actions on mf_holdings" ON public.mf_holdings;
DROP POLICY IF EXISTS "Allow all actions on event_config" ON public.event_config;
DROP POLICY IF EXISTS "Allow all actions on news" ON public.news;

-- 4. Lock down handle_new_user() trigger
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_pid TEXT := UPPER(TRIM(COALESCE(NEW.raw_user_meta_data->>'participant_id', '')));
  v_name TEXT := TRIM(COALESCE(NEW.raw_user_meta_data->>'name', 'Trader'));
  v_is_admin BOOLEAN := LOWER(COALESCE(NEW.email, '')) IN (
    'swastikgod@mudra.internal',
    'adarshgod@mudra.internal',
    'harshagodess@mudra.internal'
  );
BEGIN
  IF NOT v_is_admin AND v_pid !~ '^MUDRA(00[1-9]|0[1-9][0-9]|1[0-9]{2}|200)$' THEN
    RAISE EXCEPTION 'Unauthorized registration: invalid participant_id %', v_pid;
  END IF;

  INSERT INTO public.profiles (id, name, email, participant_id, cash, role)
  VALUES (
    NEW.id,
    LEFT(v_name, 50),
    NEW.email,
    CASE WHEN v_is_admin THEN LOWER(v_pid) ELSE v_pid END,
    CASE WHEN v_is_admin THEN 99900000000.00 ELSE 200000.00 END,
    CASE WHEN v_is_admin THEN 'admin' ELSE 'student' END
  )
  ON CONFLICT (id) DO NOTHING;

  RETURN NEW;
END;
$$;

NOTIFY pgrst, 'reload schema';
