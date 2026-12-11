-- Strict 70/30 split inside the existing atomic 100-unit monthly ceiling.
-- Historical provider calls and automatic refreshes are conservatively placed
-- in the shared bucket; no client role gains write permissions.
ALTER TABLE public.provider_credit_usage
  ADD COLUMN IF NOT EXISTS budget_bucket text NOT NULL DEFAULT 'shared'
  CHECK (budget_bucket IN ('premium', 'shared'));

CREATE INDEX IF NOT EXISTS provider_credit_usage_month_bucket_idx
  ON public.provider_credit_usage (created_at, budget_bucket);

CREATE OR REPLACE FUNCTION public.provider_api_credit_available(p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_month_start timestamptz := date_trunc('month', now());
  v_is_premium boolean := false;
  v_premium_used bigint;
  v_shared_provider_used bigint;
  v_refresh_used bigint;
  v_total_provider_used bigint;
BEGIN
  IF p_user_id IS NULL THEN RETURN false; END IF;
  SELECT lower(coalesce(p.plan, 'free')) = 'premium' AND
         (p.premium_until IS NULL OR p.premium_until > now())
  INTO v_is_premium FROM public.profiles p WHERE p.id = p_user_id;
  v_is_premium := coalesce(v_is_premium, false);

  SELECT coalesce(sum(credits), 0)::bigint INTO v_premium_used
  FROM public.provider_credit_usage
  WHERE created_at >= v_month_start AND created_at < v_month_start + interval '1 month'
    AND budget_bucket = 'premium';
  SELECT coalesce(sum(credits), 0)::bigint INTO v_shared_provider_used
  FROM public.provider_credit_usage
  WHERE created_at >= v_month_start AND created_at < v_month_start + interval '1 month'
    AND budget_bucket = 'shared';
  SELECT coalesce(sum(credits_used), 0)::bigint INTO v_refresh_used
  FROM public.job_market_refresh_runs
  WHERE started_at >= v_month_start AND started_at < v_month_start + interval '1 month';
  SELECT coalesce(sum(credits), 0)::bigint INTO v_total_provider_used
  FROM public.provider_credit_usage
  WHERE created_at >= v_month_start AND created_at < v_month_start + interval '1 month';

  RETURN v_total_provider_used + v_refresh_used < 100 AND CASE WHEN v_is_premium
    THEN v_premium_used < 70 ELSE v_shared_provider_used + v_refresh_used < 30 END;
END;
$$;

CREATE OR REPLACE FUNCTION public.reserve_provider_credit_usage(
  p_user_id uuid,
  p_provider text,
  p_operation text,
  p_credits integer DEFAULT 1
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_provider text := lower(btrim(coalesce(p_provider, '')));
  v_operation text := lower(btrim(coalesce(p_operation, '')));
  v_credits integer := coalesce(p_credits, 0);
  v_month_start timestamptz := date_trunc('month', now());
  v_is_premium boolean := false;
  v_premium_used bigint;
  v_shared_provider_used bigint;
  v_refresh_used bigint;
  v_total_provider_used bigint;
  v_rate numeric;
  v_bucket text;
BEGIN
  IF p_user_id IS NULL THEN RAISE EXCEPTION 'Utilisateur requis'; END IF;
  IF v_provider NOT IN ('geoapify', 'serper') THEN RAISE EXCEPTION 'Fournisseur invalide'; END IF;
  IF v_operation = '' OR length(v_operation) > 80 THEN RAISE EXCEPTION 'Opération invalide'; END IF;
  IF v_credits < 1 OR v_credits > 100 THEN RAISE EXCEPTION 'Nombre de crédits invalide'; END IF;

  -- Provider calls and automatic refresh reservations serialize together.
  PERFORM pg_advisory_xact_lock(18374686473);

  SELECT lower(coalesce(p.plan, 'free')) = 'premium' AND
         (p.premium_until IS NULL OR p.premium_until > now())
  INTO v_is_premium FROM public.profiles p WHERE p.id = p_user_id;
  v_is_premium := coalesce(v_is_premium, false);
  v_bucket := CASE WHEN v_is_premium THEN 'premium' ELSE 'shared' END;

  SELECT cost_chf_per_credit INTO v_rate
  FROM public.provider_credit_rates
  WHERE provider = v_provider AND operation = v_operation;
  IF v_rate IS NULL THEN RAISE EXCEPTION 'Tarif API manquant'; END IF;

  SELECT coalesce(sum(credits), 0)::bigint INTO v_premium_used
  FROM public.provider_credit_usage
  WHERE created_at >= v_month_start AND created_at < v_month_start + interval '1 month'
    AND budget_bucket = 'premium';
  SELECT coalesce(sum(credits), 0)::bigint INTO v_shared_provider_used
  FROM public.provider_credit_usage
  WHERE created_at >= v_month_start AND created_at < v_month_start + interval '1 month'
    AND budget_bucket = 'shared';
  SELECT coalesce(sum(credits_used), 0)::bigint INTO v_refresh_used
  FROM public.job_market_refresh_runs
  WHERE started_at >= v_month_start AND started_at < v_month_start + interval '1 month';
  SELECT coalesce(sum(credits), 0)::bigint INTO v_total_provider_used
  FROM public.provider_credit_usage
  WHERE created_at >= v_month_start AND created_at < v_month_start + interval '1 month';

  IF v_total_provider_used + v_refresh_used + v_credits > 100 THEN RETURN false; END IF;
  IF v_is_premium AND v_premium_used + v_credits > 70 THEN RETURN false; END IF;
  IF NOT v_is_premium AND v_shared_provider_used + v_refresh_used + v_credits > 30 THEN RETURN false; END IF;

  INSERT INTO public.provider_credit_usage(user_id, provider, operation, credits, estimated_cost_chf, budget_bucket)
  VALUES (p_user_id, v_provider, v_operation, v_credits, v_credits * v_rate, v_bucket);
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.reserve_job_market_refresh_credit(p_run_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_month_start timestamptz := date_trunc('month', now());
  v_provider_used bigint;
  v_shared_provider_used bigint;
  v_refresh_used bigint;
  v_rate numeric;
  v_rows integer;
BEGIN
  IF p_run_id IS NULL THEN RAISE EXCEPTION 'Actualisation requise'; END IF;
  PERFORM pg_advisory_xact_lock(18374686473);

  SELECT cost_chf_per_credit INTO v_rate
  FROM public.provider_credit_rates
  WHERE provider = 'serper' AND operation = 'company_search';
  IF v_rate IS NULL THEN RAISE EXCEPTION 'Tarif API Serper manquant'; END IF;

  SELECT coalesce(sum(credits), 0)::bigint INTO v_provider_used
  FROM public.provider_credit_usage
  WHERE created_at >= v_month_start AND created_at < v_month_start + interval '1 month';
  SELECT coalesce(sum(credits), 0)::bigint INTO v_shared_provider_used
  FROM public.provider_credit_usage
  WHERE created_at >= v_month_start AND created_at < v_month_start + interval '1 month'
    AND budget_bucket = 'shared';
  SELECT coalesce(sum(credits_used), 0)::bigint INTO v_refresh_used
  FROM public.job_market_refresh_runs
  WHERE started_at >= v_month_start AND started_at < v_month_start + interval '1 month';

  IF v_provider_used + v_refresh_used + 1 > 100 OR
     v_shared_provider_used + v_refresh_used + 1 > 30 THEN RETURN false; END IF;

  UPDATE public.job_market_refresh_runs
  SET credits_used = credits_used + 1,
      estimated_cost_chf = coalesce(estimated_cost_chf, 0) + v_rate
  WHERE id = p_run_id AND status = 'running';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN RAISE EXCEPTION 'Actualisation active introuvable'; END IF;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_provider_credit_usage(uuid, text, text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reserve_job_market_refresh_credit(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.provider_api_credit_available(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_provider_credit_usage(uuid, text, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.reserve_job_market_refresh_credit(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.provider_api_credit_available(uuid) TO service_role;
