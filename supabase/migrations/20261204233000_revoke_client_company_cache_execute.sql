-- Temporary immediate hardening: the current browser and deployed Edge Function
-- do not call these writers. Preserve their existing service_role grants.
REVOKE EXECUTE ON FUNCTION public.remember_company_search(text,text,text,jsonb)
  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.remember_geocoded_company_search(text,text,text,jsonb,jsonb)
  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.remember_company_directory(text,text,text,text,text)
  FROM PUBLIC, anon, authenticated;
