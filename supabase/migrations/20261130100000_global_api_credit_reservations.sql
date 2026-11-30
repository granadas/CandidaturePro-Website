-- Shared, atomic 100-credit monthly budget for all paid API calls.
-- Serper estimate uses its public starter price ($1/1,000 queries) converted
-- at the 30 Nov 2026 USD/CHF reference rate (0.8402). Geoapify is set to CHF 0
-- while operating on its free tier; update its rates if the account plan changes.
ALTER TABLE public.job_market_refresh_runs
  ADD COLUMN IF NOT EXISTS estimated_cost_chf numeric NOT NULL DEFAULT 0;

UPDATE public.provider_credit_rates
SET cost_chf_per_credit = 0.000840, updated_at = now()
WHERE provider = 'serper';

UPDATE public.job_market_refresh_runs r
SET estimated_cost_chf = r.credits_used * coalesce((
  SELECT cost_chf_per_credit
  FROM public.provider_credit_rates
  WHERE provider = 'serper' AND operation = 'company_search'
), 0.000840)
WHERE r.estimated_cost_chf = 0 AND r.credits_used > 0;

CREATE OR REPLACE FUNCTION public.global_api_credit_available()
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_month_start timestamptz := date_trunc('month', now());
  v_provider_used bigint;
  v_refresh_used bigint;
BEGIN
  SELECT coalesce(sum(credits), 0)::bigint INTO v_provider_used
  FROM public.provider_credit_usage
  WHERE created_at >= v_month_start AND created_at < v_month_start + interval '1 month';

  SELECT coalesce(sum(credits_used), 0)::bigint INTO v_refresh_used
  FROM public.job_market_refresh_runs
  WHERE started_at >= v_month_start AND started_at < v_month_start + interval '1 month';

  RETURN v_provider_used + v_refresh_used < 100;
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
  v_provider_used bigint;
  v_refresh_used bigint;
  v_rate numeric;
BEGIN
  IF p_user_id IS NULL THEN RAISE EXCEPTION 'Utilisateur requis'; END IF;
  IF v_provider NOT IN ('geoapify', 'serper') THEN RAISE EXCEPTION 'Fournisseur invalide'; END IF;
  IF v_operation = '' OR length(v_operation) > 80 THEN RAISE EXCEPTION 'Opération invalide'; END IF;
  IF v_credits < 1 OR v_credits > 100 THEN RAISE EXCEPTION 'Nombre de crédits invalide'; END IF;

  -- Both provider searches and job refreshes take this same transaction lock.
  PERFORM pg_advisory_xact_lock(18374686473);

  SELECT cost_chf_per_credit INTO v_rate
  FROM public.provider_credit_rates
  WHERE provider = v_provider AND operation = v_operation;
  IF v_rate IS NULL THEN RAISE EXCEPTION 'Tarif API manquant'; END IF;

  SELECT coalesce(sum(credits), 0)::bigint INTO v_provider_used
  FROM public.provider_credit_usage
  WHERE created_at >= v_month_start AND created_at < v_month_start + interval '1 month';

  SELECT coalesce(sum(credits_used), 0)::bigint INTO v_refresh_used
  FROM public.job_market_refresh_runs
  WHERE started_at >= v_month_start AND started_at < v_month_start + interval '1 month';

  IF v_provider_used + v_refresh_used + v_credits > 100 THEN
    RETURN false;
  END IF;

  INSERT INTO public.provider_credit_usage(user_id, provider, operation, credits, estimated_cost_chf)
  VALUES (p_user_id, v_provider, v_operation, v_credits, v_credits * v_rate);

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

  SELECT coalesce(sum(credits_used), 0)::bigint INTO v_refresh_used
  FROM public.job_market_refresh_runs
  WHERE started_at >= v_month_start AND started_at < v_month_start + interval '1 month';

  IF v_provider_used + v_refresh_used + 1 > 100 THEN
    RETURN false;
  END IF;

  UPDATE public.job_market_refresh_runs
  SET credits_used = credits_used + 1,
      estimated_cost_chf = coalesce(estimated_cost_chf, 0) + v_rate
  WHERE id = p_run_id AND status = 'running';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN RAISE EXCEPTION 'Actualisation active introuvable'; END IF;

  RETURN true;
END;
$$;

-- Keep the legacy RPC safe for any old Edge Function instance during rollout.
CREATE OR REPLACE FUNCTION public.record_provider_credit_usage(
  p_user_id uuid,
  p_provider text,
  p_operation text,
  p_credits integer DEFAULT 1
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT public.reserve_provider_credit_usage(p_user_id, p_provider, p_operation, p_credits) THEN
    RAISE EXCEPTION 'Plafond mensuel global de 100 crédits API atteint';
  END IF;
END;
$$;

-- Retire the obsolete refresh-only budget path; the Edge Function now reserves
-- each Serper request with reserve_job_market_refresh_credit.
REVOKE ALL ON FUNCTION public.job_market_can_start_refresh(integer) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.admin_get_credit_usage_statistics(p_month date DEFAULT NULL)
RETURNS TABLE(category text, label text, credits bigint, estimated_cost_chf numeric, detail text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
BEGIN
  IF NOT coalesce((SELECT p.is_admin FROM public.profiles p WHERE p.id = auth.uid()), false) THEN
    RAISE EXCEPTION 'Accès administrateur requis';
  END IF;

  RETURN QUERY
  WITH provider_totals AS (
    SELECT u.provider AS value, sum(u.credits)::bigint AS qty,
           sum(u.estimated_cost_chf)::numeric AS cost
    FROM public.provider_credit_usage u
    WHERE p_month IS NULL OR date_trunc('month', u.created_at)::date = p_month
    GROUP BY u.provider
  ),
  user_totals AS (
    SELECT coalesce(a.email::text, 'Utilisateur supprimé') AS value,
           sum(u.credits)::bigint AS qty, sum(u.estimated_cost_chf)::numeric AS cost
    FROM public.provider_credit_usage u
    LEFT JOIN auth.users a ON a.id = u.user_id
    WHERE p_month IS NULL OR date_trunc('month', u.created_at)::date = p_month
    GROUP BY coalesce(a.email::text, 'Utilisateur supprimé')
    ORDER BY cost DESC, qty DESC, value
    LIMIT 20
  ),
  operation_totals AS (
    SELECT u.provider || ' • ' || u.operation AS value,
           sum(u.credits)::bigint AS qty, sum(u.estimated_cost_chf)::numeric AS cost
    FROM public.provider_credit_usage u
    WHERE p_month IS NULL OR date_trunc('month', u.created_at)::date = p_month
    GROUP BY u.provider, u.operation
    UNION ALL
    SELECT 'Serper • Actualisation des offres',
           coalesce(sum(r.credits_used), 0)::bigint,
           coalesce(sum(r.estimated_cost_chf), 0)::numeric
    FROM public.job_market_refresh_runs r
    WHERE p_month IS NULL OR date_trunc('month', r.started_at)::date = p_month
  )
  SELECT 'provider', initcap(p.value), p.qty, p.cost, ''::text FROM provider_totals p
  UNION ALL
  SELECT 'user', u.value, u.qty, u.cost, ''::text FROM user_totals u
  UNION ALL
  SELECT 'operation', o.value, o.qty, o.cost, ''::text FROM operation_totals o
  UNION ALL
  SELECT 'summary', 'Crédits API globaux',
         (coalesce((SELECT sum(x.credits) FROM public.provider_credit_usage x
           WHERE p_month IS NULL OR date_trunc('month', x.created_at)::date = p_month), 0)
          + coalesce((SELECT sum(r.credits_used) FROM public.job_market_refresh_runs r
           WHERE p_month IS NULL OR date_trunc('month', r.started_at)::date = p_month), 0))::bigint,
         (coalesce((SELECT sum(x.estimated_cost_chf) FROM public.provider_credit_usage x
           WHERE p_month IS NULL OR date_trunc('month', x.created_at)::date = p_month), 0)
          + coalesce((SELECT sum(r.estimated_cost_chf) FROM public.job_market_refresh_runs r
           WHERE p_month IS NULL OR date_trunc('month', r.started_at)::date = p_month), 0))::numeric,
         ''::text;
END;
$$;

REVOKE ALL ON FUNCTION public.global_api_credit_available() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reserve_provider_credit_usage(uuid, text, text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reserve_job_market_refresh_credit(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_provider_credit_usage(uuid, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.global_api_credit_available() TO service_role;
GRANT EXECUTE ON FUNCTION public.reserve_provider_credit_usage(uuid, text, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.reserve_job_market_refresh_credit(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_provider_credit_usage(uuid, text, text, integer) TO service_role;
