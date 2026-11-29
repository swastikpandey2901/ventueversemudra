-- ==============================================================================
-- MUDRA PLATFORM: ADMIN RPCs, AUDIT FUNCTIONS & TEST DATA CLEANUP
-- Run this in Supabase SQL Editor (https://supabase.com/dashboard/project/iwxznhslzdyykpguefjm/sql/new)
-- ==============================================================================

-- 1. ADMIN UPDATE USER CASH RPC
CREATE OR REPLACE FUNCTION public.admin_update_user_cash(
  p_user_id UUID,
  p_cash NUMERIC
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role TEXT;
BEGIN
  -- Verify caller is admin
  SELECT role INTO v_caller_role FROM public.profiles WHERE id = auth.uid();
  IF v_caller_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Access denied. Administrator privileges required.';
  END IF;

  IF p_cash < 0 THEN
    RAISE EXCEPTION 'Cash amount cannot be negative.';
  END IF;

  UPDATE public.profiles
  SET cash = ROUND(p_cash, 2), updated_at = NOW()
  WHERE id = p_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target user profile not found.';
  END IF;

  RETURN jsonb_build_object('success', true, 'user_id', p_user_id, 'new_cash', p_cash);
END;
$$;

-- 2. ADMIN RESET USER PORTFOLIO RPC
CREATE OR REPLACE FUNCTION public.admin_reset_user_portfolio(
  p_user_id UUID,
  p_target_cash NUMERIC DEFAULT 200000.0
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_caller_role TEXT;
BEGIN
  -- Verify caller is admin
  SELECT role INTO v_caller_role FROM public.profiles WHERE id = auth.uid();
  IF v_caller_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Access denied. Administrator privileges required.';
  END IF;

  IF p_target_cash < 0 THEN
    RAISE EXCEPTION 'Cash amount cannot be negative.';
  END IF;

  -- 1. Delete user holdings across all asset classes
  DELETE FROM public.holdings WHERE user_id = p_user_id;
  DELETE FROM public.commodity_holdings WHERE user_id = p_user_id;
  DELETE FROM public.mf_holdings WHERE user_id = p_user_id;
  DELETE FROM public.savings WHERE user_id = p_user_id;

  -- 2. Reset user profile cash
  UPDATE public.profiles
  SET cash = ROUND(p_target_cash, 2), updated_at = NOW()
  WHERE id = p_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target user profile not found.';
  END IF;

  RETURN jsonb_build_object('success', true, 'user_id', p_user_id, 'reset_cash', p_target_cash);
END;
$$;

-- 2b. ADMIN SET MARKET STATUS (WITH OPTIONAL EVENT DATES)
CREATE OR REPLACE FUNCTION public.admin_set_market_status(
  p_is_active BOOLEAN,
  p_is_paused BOOLEAN,
  p_start_date TIMESTAMPTZ DEFAULT NULL,
  p_end_date TIMESTAMPTZ DEFAULT NULL
)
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
    start_date = COALESCE(p_start_date, start_date),
    end_date = COALESCE(p_end_date, end_date),
    updated_at = NOW()
  WHERE id = 'main';

  RETURN jsonb_build_object('success', true, 'is_active', p_is_active, 'is_paused', p_is_paused);
END;
$$;

-- 3. PERMISSIONS FOR RPCs
GRANT EXECUTE ON FUNCTION public.admin_update_user_cash TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_reset_user_portfolio TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_market_status TO authenticated;

-- 4. CLEANUP TEST DATA FUNCTION
CREATE OR REPLACE FUNCTION public.admin_cleanup_test_users()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_deleted_count INT := 0;
  v_test_ids UUID[];
BEGIN
  -- Collect only synthetic test runner accounts, preserving official TRIAL and MUDRA accounts
  SELECT ARRAY_AGG(id) INTO v_test_ids
  FROM public.profiles
  WHERE (
    LOWER(email) LIKE '%student_a_%'
    OR LOWER(email) LIKE '%student_b_%'
    OR LOWER(email) LIKE '%test_runner_%'
    OR LOWER(participant_id) IN ('stu_a', 'stu_b', 'tester_sys')
    OR name = 'test_runner_concurrent'
  )
  AND LOWER(email) NOT IN ('adarshgod@mudra.internal', 'swastikgod@mudra.internal', 'harshagodess@mudra.internal')
  AND LOWER(participant_id) NOT LIKE 'trial%'
  AND LOWER(participant_id) NOT LIKE 'mudra%';

  IF v_test_ids IS NOT NULL AND array_length(v_test_ids, 1) > 0 THEN
    -- Delete from child tables first
    DELETE FROM public.trades WHERE user_id = ANY(v_test_ids);
    DELETE FROM public.holdings WHERE user_id = ANY(v_test_ids);
    DELETE FROM public.trade_requests WHERE user_id = ANY(v_test_ids);
    DELETE FROM public.savings WHERE user_id = ANY(v_test_ids);
    DELETE FROM public.commodity_holdings WHERE user_id = ANY(v_test_ids);
    DELETE FROM public.mf_holdings WHERE user_id = ANY(v_test_ids);
    DELETE FROM public.shop_purchases WHERE user_id = ANY(v_test_ids);

    -- Delete from profiles
    DELETE FROM public.profiles WHERE id = ANY(v_test_ids);
    GET DIAGNOSTICS v_deleted_count = ROW_COUNT;

    -- Delete from auth.users
    DELETE FROM auth.users WHERE id = ANY(v_test_ids);
  END IF;

  RETURN jsonb_build_object('success', true, 'deleted_test_users_count', v_deleted_count);
END;
$$;

GRANT EXECUTE ON FUNCTION public.admin_cleanup_test_users TO public, authenticated;

-- 5. AUDIT QUERIES EXPOSURE FUNCTION (For Raw Output Verification)
CREATE OR REPLACE FUNCTION public.audit_role_grants()
RETURNS TABLE (
  table_name TEXT,
  grantee TEXT,
  privilege_type TEXT
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT table_name::text, grantee::text, privilege_type::text
  FROM information_schema.role_table_grants
  WHERE table_schema = 'public'
    AND grantee IN ('anon', 'authenticated')
    AND privilege_type IN ('INSERT', 'UPDATE', 'DELETE')
  ORDER BY table_name, grantee, privilege_type;
$$;

GRANT EXECUTE ON FUNCTION public.audit_role_grants TO public, authenticated;

CREATE OR REPLACE FUNCTION public.audit_admin_procs()
RETURNS TABLE (
  function_name TEXT,
  argument_types TEXT,
  security_type TEXT
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT 
    p.proname::text AS function_name,
    pg_get_function_arguments(p.oid)::text AS argument_types,
    CASE WHEN p.prosecdef THEN 'SECURITY DEFINER' ELSE 'SECURITY INVOKER' END AS security_type
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname LIKE 'admin%'
  ORDER BY p.proname;
$$;

GRANT EXECUTE ON FUNCTION public.audit_admin_procs TO public, authenticated;
