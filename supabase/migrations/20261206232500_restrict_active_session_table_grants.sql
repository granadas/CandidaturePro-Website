-- Keep the active-session table private and give service_role only the DML
-- privileges required by its Edge Function RPCs.
REVOKE ALL ON TABLE public.account_active_sessions FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.account_active_sessions TO service_role;
