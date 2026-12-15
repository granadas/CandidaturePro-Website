-- Apply only after the web app and app-services use the service-only cache RPC.
-- This closes the legacy direct-read quota bypass without stranding old clients
-- before the new route is available.
revoke execute on function public.get_cached_company_search(text, text, text)
  from public, anon, authenticated;
revoke execute on function public.get_geocoded_company_search(text, text, text)
  from public, anon, authenticated;
revoke execute on function public.get_reusable_company_search(text, text, text)
  from public, anon, authenticated;
