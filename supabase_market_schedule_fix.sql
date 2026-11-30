-- ==============================================================================
-- SCHEDULED MARKET CLOSE WINDOW (DAILY OFF-HOURS IN IST) + STRICT MANUAL STOP
-- Does NOT reset stock prices. Safe to run anytime.
-- ==============================================================================

ALTER TABLE public.event_config
ADD COLUMN IF NOT EXISTS close_start_time TEXT DEFAULT NULL,
ADD COLUMN IF NOT EXISTS close_end_time TEXT DEFAULT NULL;

CREATE OR REPLACE FUNCTION public.is_market_open()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_cfg RECORD;
  v_now TIMESTAMPTZ;
  v_ist_time TIME;
  v_close_start TIME;
  v_close_end TIME;
BEGIN
  SELECT * INTO v_cfg FROM public.event_config WHERE id = 'main';
  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  -- 1. Strict Manual Stop: if Admin turned OFF or paused, market stays CLOSED forever until Admin turns it ON.
  IF v_cfg.is_active IS FALSE OR v_cfg.is_paused IS TRUE THEN
    RETURN FALSE;
  END IF;

  -- 2. Calendar & Daily Close Schedule (when auto_schedule is TRUE)
  IF COALESCE(v_cfg.auto_schedule, TRUE) IS TRUE THEN
    v_now := NOW();

    IF v_cfg.start_date IS NOT NULL AND v_now < v_cfg.start_date THEN
      RETURN FALSE;
    END IF;
    IF v_cfg.end_date IS NOT NULL AND v_now > v_cfg.end_date THEN
      RETURN FALSE;
    END IF;

    -- Daily Scheduled Close Window (IST / Asia/Kolkata)
    IF NULLIF(TRIM(COALESCE(v_cfg.close_start_time, '')), '') IS NOT NULL
       AND NULLIF(TRIM(COALESCE(v_cfg.close_end_time, '')), '') IS NOT NULL THEN
      v_ist_time := (v_now AT TIME ZONE 'Asia/Kolkata')::TIME;
      v_close_start := v_cfg.close_start_time::TIME;
      v_close_end := v_cfg.close_end_time::TIME;

      IF v_close_start < v_close_end THEN
        -- Same-day window (e.g. 13:00 to 14:00)
        IF v_ist_time >= v_close_start AND v_ist_time < v_close_end THEN
          RETURN FALSE;
        END IF;
      ELSIF v_close_start > v_close_end THEN
        -- Overnight window (e.g. 22:00 to 09:00)
        IF v_ist_time >= v_close_start OR v_ist_time < v_close_end THEN
          RETURN FALSE;
        END IF;
      END IF;
    END IF;
  END IF;

  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.is_market_open() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_market_open() TO anon, authenticated;

-- Drop old 5-arg overload if present so PostgREST has a single clean signature
DROP FUNCTION IF EXISTS public.admin_set_market_status(BOOLEAN, BOOLEAN, TIMESTAMPTZ, TIMESTAMPTZ, BOOLEAN);

CREATE OR REPLACE FUNCTION public.admin_set_market_status(
  p_is_active BOOLEAN,
  p_is_paused BOOLEAN,
  p_start_date TIMESTAMPTZ DEFAULT NULL,
  p_end_date TIMESTAMPTZ DEFAULT NULL,
  p_auto_schedule BOOLEAN DEFAULT TRUE,
  p_close_start_time TEXT DEFAULT NULL,
  p_close_end_time TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role TEXT;
  v_open BOOLEAN;
BEGIN
  SELECT role INTO v_role FROM public.profiles WHERE id = auth.uid();
  IF v_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Access denied. Administrator privileges required.';
  END IF;

  UPDATE public.event_config
  SET
    is_active = p_is_active,
    is_paused = p_is_paused,
    start_date = p_start_date,
    end_date = p_end_date,
    auto_schedule = p_auto_schedule,
    close_start_time = NULLIF(TRIM(COALESCE(p_close_start_time, '')), ''),
    close_end_time = NULLIF(TRIM(COALESCE(p_close_end_time, '')), ''),
    updated_at = NOW()
  WHERE id = 'main';

  v_open := public.is_market_open();

  RETURN jsonb_build_object(
    'success', true,
    'is_active', p_is_active,
    'is_paused', p_is_paused,
    'is_open', v_open,
    'auto_schedule', p_auto_schedule,
    'start_date', p_start_date,
    'end_date', p_end_date,
    'close_start_time', p_close_start_time,
    'close_end_time', p_close_end_time
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_set_market_status(BOOLEAN, BOOLEAN, TIMESTAMPTZ, TIMESTAMPTZ, BOOLEAN, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_set_market_status(BOOLEAN, BOOLEAN, TIMESTAMPTZ, TIMESTAMPTZ, BOOLEAN, TEXT, TEXT) TO authenticated;

NOTIFY pgrst, 'reload schema';
