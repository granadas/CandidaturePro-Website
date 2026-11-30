-- This legacy RPC allocates only against the refresh ledger and is no longer
-- called by the app. Remove the remaining service_role execution path so all
-- refresh credits can only be reserved by reserve_job_market_refresh_credit.
REVOKE ALL ON FUNCTION public.job_market_can_start_refresh(integer)
FROM PUBLIC, anon, authenticated, service_role;
