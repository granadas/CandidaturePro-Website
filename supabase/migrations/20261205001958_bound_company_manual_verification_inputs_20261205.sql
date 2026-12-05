CREATE OR REPLACE FUNCTION public.queue_company_manual_verification(
  p_company_name text,
  p_city text,
  p_address text,
  p_website text,
  p_sector text,
  p_source text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_user uuid := auth.uid();
  v_key text;
  v_id uuid;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Authentification requise';
  END IF;

  IF length(trim(coalesce(p_company_name, ''))) < 2
     OR length(trim(coalesce(p_company_name, ''))) > 300
     OR length(trim(coalesce(p_city, ''))) > 200
     OR length(trim(coalesce(p_address, ''))) > 1000
     OR length(trim(coalesce(p_website, ''))) > 2000
     OR length(trim(coalesce(p_sector, ''))) > 300
     OR length(coalesce(p_source, '')) > 500 THEN
    RAISE EXCEPTION 'Données de vérification trop longues ou invalides';
  END IF;

  v_key := public.normalize_company_key(p_company_name, p_city);
  IF v_key IS NULL OR v_key = '' THEN
    RAISE EXCEPTION 'Clé entreprise invalide';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.company_directory d
    WHERE d.company_key = v_key
      AND (
        d.company_status = 'inactive'
        OR nullif(trim(coalesce(d.hr_email, d.general_email, '')), '') IS NOT NULL
      )
  ) THEN
    RETURN NULL;
  END IF;

  SELECT id INTO v_id
  FROM public.company_manual_verification_requests
  WHERE company_key = v_key AND status = 'pending'
  LIMIT 1;

  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.company_manual_verification_requests
    WHERE company_key = v_key
      AND status = 'not_found'
      AND coalesce(reviewed_at, created_at) >= now() - interval '30 days'
  ) THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.company_manual_verification_requests(
    company_key, company_name, city, address, website, sector, source, requested_by
  )
  VALUES (
    v_key,
    trim(coalesce(p_company_name, '')),
    trim(coalesce(p_city, '')),
    trim(coalesce(p_address, '')),
    trim(coalesce(p_website, '')),
    trim(coalesce(p_sector, '')),
    coalesce(p_source, ''),
    v_user
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$function$;
