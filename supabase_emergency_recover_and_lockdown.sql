-- ==============================================================================
-- EMERGENCY RECOVERY & SECURITY LOCKDOWN
-- 1. Purges all fake "Venture Worse" / "MUDRA000" / unauthorized accounts
-- 2. Deletes vandalized "Venture Worse" news article
-- 3. Restores all zeroed-out official participants (MUDRA001-MUDRA200) to 2,00,000
-- 4. Resets all 30 stocks to start_price (IPO) & refreshes market_snapshot
-- 5. Locks down handle_new_user() so fake MUDRA000 accounts can NEVER be created
-- ==============================================================================

-- 1. Remove fake/unauthorized accounts (keeps ONLY MUDRA001-MUDRA200 & the 3 admins)
DO $$
DECLARE
  v_fake_ids UUID[];
BEGIN
  SELECT COALESCE(ARRAY_AGG(id), '{}'::UUID[]) INTO v_fake_ids
  FROM public.profiles
  WHERE COALESCE(role, 'student') != 'admin'
    AND (
      participant_id IS NULL
      OR participant_id !~ '^MUDRA(00[1-9]|0[1-9][0-9]|1[0-9]{2}|200)$'
      OR name ILIKE '%Venture Worse%'
    );

  IF ARRAY_LENGTH(v_fake_ids, 1) > 0 THEN
    DELETE FROM public.trades WHERE user_id = ANY(v_fake_ids);
    DELETE FROM public.holdings WHERE user_id = ANY(v_fake_ids);
    DELETE FROM public.savings WHERE user_id = ANY(v_fake_ids);
    DELETE FROM public.commodity_holdings WHERE user_id = ANY(v_fake_ids);
    DELETE FROM public.mf_holdings WHERE user_id = ANY(v_fake_ids);
    DELETE FROM public.profiles WHERE id = ANY(v_fake_ids);
    DELETE FROM auth.users WHERE id = ANY(v_fake_ids);
  END IF;
END $$;

-- 2. Delete vandalized "Venture Worse" news post
DELETE FROM public.news WHERE headline ILIKE '%Venture Worse%';

-- 3. Restore official participants (MUDRA001-MUDRA200) whose cash was zeroed or inflated
UPDATE public.profiles
SET
  cash = 200000.00,
  updated_at = NOW()
WHERE COALESCE(role, 'student') != 'admin'
  AND participant_id ~ '^MUDRA(00[1-9]|0[1-9][0-9]|1[0-9]{2}|200)$'
  AND (cash <= 0 OR cash >= 900000000);

-- 4. Reset all 30 stocks to IPO start_price
DO $$
DECLARE
  v_now_ms BIGINT := (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT;
  v_time_str TEXT := TO_CHAR(NOW(), 'HH12:MI am');
BEGIN
  UPDATE public.stocks
  SET
    current_price = start_price,
    previous_price = start_price,
    buy_volume = 0,
    sell_volume = 0,
    pending_shock = NULL,
    pending_shock_at = NULL,
    price_history = jsonb_build_array(
      jsonb_build_object(
        'price', start_price, 'timestamp', v_now_ms - 10000, 'time', v_time_str,
        'open', start_price, 'high', start_price, 'low', start_price, 'close', start_price,
        'isBullish', true, 'changePct', 0
      ),
      jsonb_build_object(
        'price', start_price, 'timestamp', v_now_ms, 'time', v_time_str,
        'open', start_price, 'high', start_price, 'low', start_price, 'close', start_price,
        'isBullish', true, 'changePct', 0
      )
    ),
    updated_at = NOW()
  WHERE ticker IS NOT NULL;

  UPDATE public.event_config
  SET crash_recovery_ticks = 0, updated_at = NOW()
  WHERE id = 'main';
END $$;

SELECT public.refresh_market_snapshot();

-- 5. Lock down handle_new_user() so fake MUDRA000 accounts can NEVER sign up again
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_pid TEXT := UPPER(TRIM(COALESCE(NEW.raw_user_meta_data->>'participant_id', '')));
  v_name TEXT := TRIM(COALESCE(NEW.raw_user_meta_data->>'name', 'Trader'));
  v_is_admin BOOLEAN := v_pid IN ('ADARSHGOD', 'SWASTIKGOD', 'HARSHAGODESS');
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
