-- Shared, fail-closed Gemini cost guard. This migration is source-only until
-- Supabase approves the existing pending migration sequence.
CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA private TO service_role;

CREATE TABLE IF NOT EXISTS private.gemini_budget_config (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT false,
  monthly_budget_micro_usd bigint NOT NULL DEFAULT 8500000 CHECK (monthly_budget_micro_usd >= 0),
  monthly_budget_micro_chf bigint NOT NULL DEFAULT 10000000 CHECK (monthly_budget_micro_chf >= 0),
  premium_user_monthly_micro_chf bigint NOT NULL DEFAULT 1000000 CHECK (premium_user_monthly_micro_chf >= 0),
  usd_per_chf_micro bigint NOT NULL DEFAULT 850000 CHECK (usd_per_chf_micro > 0),
  free_user_monthly_micro_usd bigint NOT NULL DEFAULT 0 CHECK (free_user_monthly_micro_usd >= 0),
  premium_user_monthly_micro_usd bigint NOT NULL DEFAULT 850000 CHECK (premium_user_monthly_micro_usd >= 0),
  input_price_micro_usd_per_million bigint NOT NULL DEFAULT 0 CHECK (input_price_micro_usd_per_million >= 0),
  output_price_micro_usd_per_million bigint NOT NULL DEFAULT 0 CHECK (output_price_micro_usd_per_million >= 0),
  max_input_bytes integer NOT NULL DEFAULT 30000 CHECK (max_input_bytes >= 0),
  max_output_tokens integer NOT NULL DEFAULT 1800 CHECK (max_output_tokens >= 0),
  input_token_safety_multiplier integer NOT NULL DEFAULT 2 CHECK (input_token_safety_multiplier BETWEEN 1 AND 4),
  alert_threshold_percent integer NOT NULL DEFAULT 80 CHECK (alert_threshold_percent BETWEEN 1 AND 99),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO private.gemini_budget_config(singleton) VALUES (true) ON CONFLICT (singleton) DO NOTHING;

CREATE TABLE IF NOT EXISTS private.gemini_budget_reservations (
  reservation_id uuid PRIMARY KEY,
  month_start date NOT NULL,
  user_id uuid NOT NULL,
  estimated_micro_usd bigint NOT NULL CHECK (estimated_micro_usd > 0),
  settled_micro_usd bigint,
  status text NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'settled')),
  input_price_micro_usd_per_million bigint NOT NULL,
  output_price_micro_usd_per_million bigint NOT NULL,
  input_token_safety_multiplier integer NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  outcome text
);
CREATE INDEX IF NOT EXISTS gemini_budget_reservations_month_user_idx
  ON private.gemini_budget_reservations(month_start, user_id, status);
CREATE INDEX IF NOT EXISTS gemini_budget_reservations_expiry_idx
  ON private.gemini_budget_reservations(expires_at) WHERE status = 'reserved';

CREATE TABLE IF NOT EXISTS private.gemini_budget_alerts (
  month_start date NOT NULL,
  alert_type text NOT NULL CHECK (alert_type IN ('threshold', 'reservation_overrun')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (month_start, alert_type)
);

ALTER TABLE private.gemini_budget_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.gemini_budget_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.gemini_budget_alerts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.gemini_budget_config, private.gemini_budget_reservations, private.gemini_budget_alerts
  FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE private.gemini_budget_config, private.gemini_budget_reservations, private.gemini_budget_alerts
  TO service_role;

CREATE OR REPLACE FUNCTION private.gemini_budget_admin_authorized()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
  SELECT coalesce((SELECT p.is_admin FROM public.profiles p WHERE p.id = auth.uid()), false)
$$;
REVOKE ALL ON FUNCTION private.gemini_budget_admin_authorized() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.gemini_budget_admin_authorized() TO service_role;

CREATE OR REPLACE FUNCTION public.admin_configure_gemini_budget(
  p_monthly_budget_micro_chf bigint,
  p_premium_user_monthly_micro_chf bigint,
  p_usd_per_chf_micro bigint,
  p_free_user_monthly_micro_usd bigint,
  p_input_price_micro_usd_per_million bigint,
  p_output_price_micro_usd_per_million bigint,
  p_max_input_bytes integer,
  p_max_output_tokens integer,
  p_input_token_safety_multiplier integer DEFAULT 2
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = private, public, auth, pg_temp
AS $$
BEGIN
  IF NOT private.gemini_budget_admin_authorized() THEN RAISE EXCEPTION 'Accès administrateur requis'; END IF;
  IF p_monthly_budget_micro_chf < 0 OR p_premium_user_monthly_micro_chf < 0 OR p_usd_per_chf_micro <= 0 OR
     p_free_user_monthly_micro_usd < 0 OR
     p_input_price_micro_usd_per_million < 0 OR p_output_price_micro_usd_per_million < 0 OR
     p_max_input_bytes < 0 OR p_max_output_tokens < 0 OR
     p_input_token_safety_multiplier NOT BETWEEN 1 AND 4 THEN
    RAISE EXCEPTION 'Configuration Gemini invalide';
  END IF;

  PERFORM pg_advisory_xact_lock(18374686474);
  UPDATE private.gemini_budget_config SET
    monthly_budget_micro_chf = p_monthly_budget_micro_chf,
    premium_user_monthly_micro_chf = p_premium_user_monthly_micro_chf,
    usd_per_chf_micro = p_usd_per_chf_micro,
    monthly_budget_micro_usd = floor((p_monthly_budget_micro_chf::numeric * p_usd_per_chf_micro) / 1000000)::bigint,
    free_user_monthly_micro_usd = p_free_user_monthly_micro_usd,
    premium_user_monthly_micro_usd = floor((p_premium_user_monthly_micro_chf::numeric * p_usd_per_chf_micro) / 1000000)::bigint,
    input_price_micro_usd_per_million = p_input_price_micro_usd_per_million,
    output_price_micro_usd_per_million = p_output_price_micro_usd_per_million,
    max_input_bytes = p_max_input_bytes,
    max_output_tokens = p_max_output_tokens,
    input_token_safety_multiplier = p_input_token_safety_multiplier,
    updated_at = now()
  WHERE singleton;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_set_gemini_ai_enabled(p_enabled boolean)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = private, public, auth, pg_temp
AS $$
DECLARE v_config private.gemini_budget_config%ROWTYPE;
        v_month date := date_trunc('month', timezone('UTC', now()))::date;
BEGIN
  IF NOT private.gemini_budget_admin_authorized() THEN RAISE EXCEPTION 'Accès administrateur requis'; END IF;
  PERFORM pg_advisory_xact_lock(18374686474);
  SELECT * INTO v_config FROM private.gemini_budget_config WHERE singleton FOR UPDATE;
  IF p_enabled THEN
    IF v_config.monthly_budget_micro_usd <= 0 OR v_config.premium_user_monthly_micro_usd <= 0 OR
       v_config.input_price_micro_usd_per_million <= 0 OR v_config.output_price_micro_usd_per_million <= 0 OR
       v_config.max_input_bytes <= 0 OR v_config.max_output_tokens <= 0 THEN
      RAISE EXCEPTION 'Budget, tarifs et plafonds Gemini doivent être configurés avant activation';
    END IF;
    IF EXISTS (SELECT 1 FROM private.gemini_budget_alerts WHERE month_start = v_month AND alert_type = 'reservation_overrun') THEN
      RAISE EXCEPTION 'Gemini reste désactivé après un dépassement de réservation ce mois-ci';
    END IF;
  END IF;
  UPDATE private.gemini_budget_config SET enabled = p_enabled, updated_at = now() WHERE singleton;
  RETURN p_enabled;
END;
$$;

CREATE OR REPLACE FUNCTION public.reserve_gemini_usage(
  p_reservation_id uuid,
  p_user_id uuid,
  p_input_bytes integer,
  p_output_tokens integer
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = private, public, auth, pg_temp
AS $$
DECLARE
  v_config private.gemini_budget_config%ROWTYPE;
  v_month date := date_trunc('month', timezone('UTC', now()))::date;
  v_plan text := 'free';
  v_user_limit bigint := 0;
  v_input_cost numeric;
  v_output_cost numeric;
  v_estimate bigint;
  v_global_used bigint;
  v_user_used bigint;
  v_existing private.gemini_budget_reservations%ROWTYPE;
BEGIN
  IF p_reservation_id IS NULL OR p_user_id IS NULL THEN RAISE EXCEPTION 'Réservation et utilisateur requis'; END IF;
  IF p_input_bytes < 1 OR p_output_tokens < 1 THEN RAISE EXCEPTION 'Taille de requête invalide'; END IF;
  PERFORM pg_advisory_xact_lock(18374686474);

  -- An expired request may have reached Gemini before its Edge Function stopped.
  -- Charge its full reservation instead of returning uncertain budget to callers.
  UPDATE private.gemini_budget_reservations
  SET status = 'settled', settled_micro_usd = estimated_micro_usd,
      settled_at = now(), outcome = 'expired_uncertain'
  WHERE status = 'reserved' AND expires_at <= now();

  SELECT * INTO v_existing FROM private.gemini_budget_reservations
  WHERE reservation_id = p_reservation_id;
  IF FOUND THEN
    RETURN jsonb_build_object('allowed', v_existing.status = 'reserved' AND v_existing.user_id = p_user_id,
      'estimated_micro_usd', v_existing.estimated_micro_usd, 'idempotent', true);
  END IF;

  SELECT * INTO v_config FROM private.gemini_budget_config WHERE singleton;
  IF NOT coalesce(v_config.enabled, false) OR v_config.monthly_budget_micro_usd <= 0 OR
     v_config.input_price_micro_usd_per_million <= 0 OR v_config.output_price_micro_usd_per_million <= 0 OR
     p_input_bytes > v_config.max_input_bytes OR p_output_tokens > v_config.max_output_tokens THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'disabled_or_request_limit');
  END IF;

  SELECT CASE WHEN lower(coalesce(p.plan, 'free')) = 'premium' AND (p.premium_until IS NULL OR p.premium_until > now())
    THEN 'premium' ELSE 'free' END
  INTO v_plan FROM public.profiles p WHERE p.id = p_user_id;
  IF NOT FOUND THEN v_plan := 'free'; END IF;
  v_user_limit := CASE WHEN v_plan = 'premium' THEN v_config.premium_user_monthly_micro_usd
    ELSE v_config.free_user_monthly_micro_usd END;
  IF v_user_limit <= 0 THEN RETURN jsonb_build_object('allowed', false, 'reason', 'user_budget_disabled'); END IF;

  v_input_cost := ceil((p_input_bytes::numeric * v_config.input_token_safety_multiplier *
    v_config.input_price_micro_usd_per_million) / 1000000);
  v_output_cost := ceil((p_output_tokens::numeric * v_config.output_price_micro_usd_per_million) / 1000000);
  v_estimate := greatest(1, (v_input_cost + v_output_cost)::bigint);

  SELECT coalesce(sum(CASE WHEN status = 'reserved' THEN estimated_micro_usd ELSE settled_micro_usd END), 0)::bigint
  INTO v_global_used FROM private.gemini_budget_reservations WHERE month_start = v_month;
  SELECT coalesce(sum(CASE WHEN status = 'reserved' THEN estimated_micro_usd ELSE settled_micro_usd END), 0)::bigint
  INTO v_user_used FROM private.gemini_budget_reservations WHERE month_start = v_month AND user_id = p_user_id;
  IF v_global_used + v_estimate > v_config.monthly_budget_micro_usd OR v_user_used + v_estimate > v_user_limit THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'budget_exhausted');
  END IF;

  INSERT INTO private.gemini_budget_reservations(
    reservation_id, month_start, user_id, estimated_micro_usd,
    input_price_micro_usd_per_million, output_price_micro_usd_per_million,
    input_token_safety_multiplier, expires_at
  ) VALUES (
    p_reservation_id, v_month, p_user_id, v_estimate,
    v_config.input_price_micro_usd_per_million, v_config.output_price_micro_usd_per_million,
    v_config.input_token_safety_multiplier, now() + interval '10 minutes'
  );

  IF (v_global_used + v_estimate)::numeric * 100 >= v_config.monthly_budget_micro_usd::numeric * v_config.alert_threshold_percent THEN
    INSERT INTO private.gemini_budget_alerts(month_start, alert_type)
    VALUES (v_month, 'threshold') ON CONFLICT DO NOTHING;
  END IF;
  RETURN jsonb_build_object('allowed', true, 'estimated_micro_usd', v_estimate, 'plan', v_plan);
END;
$$;

CREATE OR REPLACE FUNCTION public.settle_gemini_usage(
  p_reservation_id uuid,
  p_input_tokens integer,
  p_output_tokens integer,
  p_provider_succeeded boolean
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = private, public, auth, pg_temp
AS $$
DECLARE
  v_reservation private.gemini_budget_reservations%ROWTYPE;
  v_config private.gemini_budget_config%ROWTYPE;
  v_month date := date_trunc('month', timezone('UTC', now()))::date;
  v_actual bigint;
  v_used bigint;
BEGIN
  IF p_reservation_id IS NULL THEN RAISE EXCEPTION 'Réservation requise'; END IF;
  PERFORM pg_advisory_xact_lock(18374686474);
  SELECT * INTO v_reservation FROM private.gemini_budget_reservations
  WHERE reservation_id = p_reservation_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Réservation Gemini introuvable'; END IF;
  IF v_reservation.status = 'settled' THEN
    RETURN jsonb_build_object('settled', true, 'idempotent', true, 'settled_micro_usd', v_reservation.settled_micro_usd);
  END IF;

  IF p_provider_succeeded IS TRUE AND p_input_tokens >= 0 AND p_output_tokens >= 0 THEN
    v_actual := ceil((p_input_tokens::numeric * v_reservation.input_price_micro_usd_per_million +
      p_output_tokens::numeric * v_reservation.output_price_micro_usd_per_million) / 1000000)::bigint;
  ELSE
    v_actual := v_reservation.estimated_micro_usd;
  END IF;

  UPDATE private.gemini_budget_reservations SET
    status = 'settled', settled_micro_usd = v_actual, settled_at = now(),
    outcome = CASE WHEN v_actual > estimated_micro_usd THEN 'reservation_overrun'
                   WHEN p_provider_succeeded IS TRUE THEN 'settled_usage' ELSE 'provider_error_charged_max' END
  WHERE reservation_id = p_reservation_id;

  IF v_actual > v_reservation.estimated_micro_usd THEN
    UPDATE private.gemini_budget_config SET enabled = false, updated_at = now() WHERE singleton;
    INSERT INTO private.gemini_budget_alerts(month_start, alert_type)
    VALUES (v_reservation.month_start, 'reservation_overrun') ON CONFLICT DO NOTHING;
  END IF;

  SELECT * INTO v_config FROM private.gemini_budget_config WHERE singleton;
  SELECT coalesce(sum(CASE WHEN status = 'reserved' THEN estimated_micro_usd ELSE settled_micro_usd END), 0)::bigint
  INTO v_used FROM private.gemini_budget_reservations WHERE month_start = v_month;
  IF v_config.monthly_budget_micro_usd > 0 AND
     v_used::numeric * 100 >= v_config.monthly_budget_micro_usd::numeric * v_config.alert_threshold_percent THEN
    INSERT INTO private.gemini_budget_alerts(month_start, alert_type)
    VALUES (v_month, 'threshold') ON CONFLICT DO NOTHING;
  END IF;
  RETURN jsonb_build_object('settled', true, 'idempotent', false, 'settled_micro_usd', v_actual,
    'overrun', v_actual > v_reservation.estimated_micro_usd);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_get_gemini_budget_status()
RETURNS TABLE(enabled boolean, month_start date, budget_micro_usd bigint, used_micro_usd bigint,
  remaining_micro_usd bigint, threshold_alert boolean, overrun_alert boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = private, public, auth, pg_temp
AS $$
DECLARE v_month date := date_trunc('month', timezone('UTC', now()))::date;
        v_budget bigint;
        v_used bigint;
BEGIN
  IF NOT private.gemini_budget_admin_authorized() THEN RAISE EXCEPTION 'Accès administrateur requis'; END IF;
  SELECT c.monthly_budget_micro_usd INTO v_budget FROM private.gemini_budget_config c WHERE c.singleton;
  SELECT coalesce(sum(CASE WHEN r.status = 'reserved' THEN r.estimated_micro_usd ELSE r.settled_micro_usd END), 0)::bigint
    INTO v_used FROM private.gemini_budget_reservations r WHERE r.month_start = v_month;
  RETURN QUERY SELECT c.enabled, v_month, v_budget, v_used, greatest(0, v_budget - v_used),
    EXISTS (SELECT 1 FROM private.gemini_budget_alerts a WHERE a.month_start = v_month AND a.alert_type = 'threshold'),
    EXISTS (SELECT 1 FROM private.gemini_budget_alerts a WHERE a.month_start = v_month AND a.alert_type = 'reservation_overrun')
  FROM private.gemini_budget_config c WHERE c.singleton;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_configure_gemini_budget(bigint,bigint,bigint,bigint,bigint,bigint,integer,integer,integer) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_set_gemini_ai_enabled(boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_get_gemini_budget_status() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.reserve_gemini_usage(uuid,uuid,integer,integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.settle_gemini_usage(uuid,integer,integer,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_configure_gemini_budget(bigint,bigint,bigint,bigint,bigint,bigint,integer,integer,integer) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_set_gemini_ai_enabled(boolean) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_get_gemini_budget_status() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.reserve_gemini_usage(uuid,uuid,integer,integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.settle_gemini_usage(uuid,integer,integer,boolean) TO service_role;
