CREATE OR REPLACE FUNCTION public.consume_my_candidature(p_application_key text, p_company_id bigint DEFAULT NULL::bigint, p_company_name text DEFAULT NULL::text, p_company_city text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_plan text;
  v_premium_until timestamptz;
  v_month date := date_trunc('month', now())::date;
  v_used integer := 0;
  v_is_premium boolean := false;
  v_exists boolean := false;
  v_company_name text := nullif(btrim(coalesce(p_company_name, '')), '');
  v_company_city text := nullif(btrim(coalesce(p_company_city, '')), '');
begin
  if auth.uid() is null then raise exception 'Utilisateur non authentifié'; end if;
  if p_application_key is null or length(btrim(p_application_key)) = 0 or length(p_application_key) > 600 then
    raise exception 'Clé de candidature invalide';
  end if;
  if p_company_id is not null and p_company_id <= 0 then raise exception 'Entreprise invalide'; end if;
  if length(coalesce(v_company_name, '')) > 220 or length(coalesce(v_company_city, '')) > 120 then
    raise exception 'Informations entreprise invalides';
  end if;
  -- Serialize all candidature quota checks for this user and month.
  -- Hash collisions only cause extra serialization; they cannot bypass the limit.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(auth.uid()::text || ':' || v_month::text, 0)
  );
  select plan, premium_until into v_plan, v_premium_until
    from public.profiles where id = auth.uid();
  v_is_premium := lower(coalesce(v_plan, 'free')) = 'premium'
    and (v_premium_until is null or v_premium_until > now());
  select exists (
    select 1 from public.candidature_usage
    where user_id = auth.uid() and month_start = v_month and application_key = p_application_key
  ) into v_exists;
  select count(*) into v_used from public.candidature_usage
    where user_id = auth.uid() and month_start = v_month;
  if not v_is_premium and not v_exists and v_used >= 5 then
    return jsonb_build_object('allowed', false, 'premium', false, 'already_counted', false,
      'used', v_used, 'limit', 5, 'message', 'Limite mensuelle atteinte');
  end if;
  insert into public.candidature_usage (
    user_id, month_start, application_key, company_id, company_name, company_city
  ) values (
    auth.uid(), v_month, p_application_key, p_company_id, v_company_name, v_company_city
  )
  on conflict (user_id, month_start, application_key) do update
    set company_id = coalesce(excluded.company_id, public.candidature_usage.company_id),
        company_name = coalesce(excluded.company_name, public.candidature_usage.company_name),
        company_city = coalesce(excluded.company_city, public.candidature_usage.company_city);
  select count(*) into v_used from public.candidature_usage
    where user_id = auth.uid() and month_start = v_month;
  return jsonb_build_object(
    'allowed', true, 'premium', v_is_premium, 'already_counted', v_exists, 'used', v_used, 'limit', 5,
    'message', case when v_is_premium then 'Premium illimité'
                    when v_exists then 'Candidature déjà comptée ce mois'
                    else 'Candidature comptabilisée' end);
end;
$function$
;
