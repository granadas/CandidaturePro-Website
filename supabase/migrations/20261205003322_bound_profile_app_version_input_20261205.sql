CREATE OR REPLACE FUNCTION public.touch_my_profile(p_app_version text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  IF length(coalesce(p_app_version, '')) > 80 THEN
    RAISE EXCEPTION 'Version de l’application trop longue';
  END IF;

  UPDATE public.profiles
  SET last_login_at = now(),
      app_version = p_app_version,
      updated_at = now()
  WHERE id = auth.uid();
END;
$function$;
