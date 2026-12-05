-- Minimize direct API role grants on RLS-protected tables.
-- RLS policies remain unchanged; service_role and postgres privileges are untouched.

REVOKE ALL PRIVILEGES ON TABLE
  public.ai_monthly_usage,
  public.app_releases,
  public.candidate_identity_change_requests,
  public.candidature_usage,
  public.job_market_offers,
  public.monthly_feature_usage
FROM anon, authenticated;

-- Published release notes are intentionally public-readable.
GRANT SELECT ON TABLE public.app_releases TO anon, authenticated;

-- Authenticated users may read their own usage through existing SELECT policies.
GRANT SELECT ON TABLE
  public.ai_monthly_usage,
  public.candidature_usage,
  public.job_market_offers,
  public.monthly_feature_usage
TO authenticated;

-- Users may submit and read their own identity-change requests.
GRANT SELECT, INSERT ON TABLE public.candidate_identity_change_requests TO authenticated;
