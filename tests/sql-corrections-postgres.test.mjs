import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import test from "node:test";

const databaseUrl = process.env.CANDIDATURE_SQL_TEST_DATABASE_URL;

function psql(args) {
  return execFileSync("psql", [
    databaseUrl,
    "-X",
    "-v",
    "ON_ERROR_STOP=1",
    ...args
  ], { encoding: "utf8" });
}

function expectDenied(sql, pattern) {
  let failure;
  try {
    psql(["-c", sql]);
  } catch (error) {
    failure = error;
  }
  assert.ok(failure, "expected the SQL statement to be rejected");
  assert.match(String(failure.stderr), pattern);
}

function asUser(userId, statement) {
  return [
    "BEGIN;",
    "SET LOCAL ROLE authenticated;",
    "SET LOCAL request.jwt.claim.role = 'authenticated';",
    "SET LOCAL request.jwt.claim.sub = '" + userId + "';",
    statement + ";",
    "ROLLBACK;"
  ].join("\n");
}

function asUserCommit(userId, statement) {
  return [
    "BEGIN;",
    "SET LOCAL ROLE authenticated;",
    "SET LOCAL request.jwt.claim.role = 'authenticated';",
    "SET LOCAL request.jwt.claim.sub = '" + userId + "';",
    statement + ";",
    "COMMIT;"
  ].join("\n");
}

test("production SQL corrections preserve Premium and server-only cache rules in disposable PostgreSQL", {
  skip: !databaseUrl
}, () => {
  const database = psql(["-A", "-t", "-c", "select current_database()"]).trim();
  assert.equal(database, "candidaturepro_sql_test",
    "refusing to alter a database not explicitly named candidaturepro_sql_test");

  const bootstrap = [
    "DO $roles$ BEGIN",
    "  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE 'CREATE ROLE anon NOLOGIN'; END IF;",
    "  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE 'CREATE ROLE authenticated NOLOGIN'; END IF;",
    "  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE 'CREATE ROLE service_role NOLOGIN'; END IF;",
    "END $roles$;",
    "CREATE SCHEMA IF NOT EXISTS auth;",
    "CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $auth$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $auth$;",
    "CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $auth$ SELECT NULLIF(current_setting('request.jwt.claim.role', true), '') $auth$;",
    "GRANT USAGE ON SCHEMA auth TO authenticated, anon, service_role;",
    "GRANT EXECUTE ON FUNCTION auth.uid(), auth.role() TO authenticated, anon, service_role;",
    "CREATE TABLE public.company_search_cache (search_key text, cache_identity text, company_key text, company_id bigint, company_name text, city text, sector text, email text, website text, address text, phone text, source text, refreshed_at timestamptz, latitude float8, longitude float8, UNIQUE(search_key, cache_identity));",
    "CREATE TABLE public.company_directory (company_key text PRIMARY KEY, company_name text, city text, website text, general_email text, hr_email text, company_status text, source text, updated_at timestamptz);",
    "CREATE TABLE public.company_blocked_emails (company_key text, email text);",
    "CREATE TABLE public.company_search_centers (city_key text PRIMARY KEY, latitude float8, longitude float8, updated_at timestamptz);",
    "CREATE FUNCTION public.normalize_company_search_key(text, text, integer) RETURNS text LANGUAGE sql IMMUTABLE AS $norm$ SELECT lower($1 || '|' || $2 || '|' || $3::text) $norm$;",
    "CREATE FUNCTION public.normalize_company_key(text, text) RETURNS text LANGUAGE sql IMMUTABLE AS $norm$ SELECT lower($1 || '|' || $2) $norm$;",
    "CREATE FUNCTION public.remember_company_search(p_sector text, p_city text, p_radius text, p_companies jsonb) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $old$ BEGIN IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Authentification requise'; END IF; RETURN 0; END; $old$;",
    "CREATE FUNCTION public.remember_geocoded_company_search(p_sector text, p_city text, p_radius text, p_companies jsonb, p_center jsonb) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'auth', 'pg_temp' AS $old$ BEGIN IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Authentification requise'; END IF; RETURN 0; END; $old$;",
    "CREATE FUNCTION public.remember_company_directory(text, text, text, text, text) RETURNS boolean LANGUAGE sql AS $old$ SELECT true $old$;",
    "CREATE FUNCTION public.get_cached_company_search(text, text, text) RETURNS integer LANGUAGE sql AS $old$ SELECT NULL::integer $old$;",
    "CREATE FUNCTION public.get_geocoded_company_search(text, text, text) RETURNS integer LANGUAGE sql AS $old$ SELECT NULL::integer $old$;",
    "CREATE FUNCTION public.get_reusable_company_search(text, text, text) RETURNS integer LANGUAGE sql AS $old$ SELECT NULL::integer $old$;",
    "REVOKE EXECUTE ON FUNCTION public.remember_company_search(text, text, text, jsonb), public.remember_geocoded_company_search(text, text, text, jsonb, jsonb), public.remember_company_directory(text, text, text, text, text) FROM PUBLIC, anon, authenticated;",
    "GRANT EXECUTE ON FUNCTION public.remember_company_search(text, text, text, jsonb), public.remember_geocoded_company_search(text, text, text, jsonb, jsonb), public.remember_company_directory(text, text, text, text, text) TO service_role;",
    "CREATE TABLE public.profiles (id uuid PRIMARY KEY, plan text NOT NULL, premium_until timestamptz);",
    "INSERT INTO public.profiles(id, plan, premium_until) VALUES",
    "  ('10000000-0000-0000-0000-000000000001', 'premium', NULL),",
    "  ('10000000-0000-0000-0000-000000000002', 'free', NULL),",
    "  ('10000000-0000-0000-0000-000000000003', 'premium', now() - interval '1 day'),",
    "  ('10000000-0000-0000-0000-000000000004', 'free', NULL);",
    "ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;",
    "CREATE POLICY profiles_read_own_quota ON public.profiles FOR SELECT TO authenticated USING (id = (SELECT auth.uid()));",
    "CREATE TABLE public.company_search_usage (user_id uuid NOT NULL, month_start date NOT NULL);",
    // This disposable fixture mirrors the deployed RPC contract inspected read-only.
    // The function is provisioned in the database outside the tracked migration set.
    "CREATE FUNCTION public.consume_my_company_search() RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $quota$ DECLARE v_user uuid := auth.uid(); v_month date := date_trunc('month', now())::date; v_plan text; v_premium_until timestamptz; v_used integer := 0; v_premium boolean := false; BEGIN IF v_user IS NULL THEN RAISE EXCEPTION 'Utilisateur non authentifié'; END IF; SELECT plan, premium_until INTO v_plan, v_premium_until FROM public.profiles WHERE id = v_user; v_premium := lower(coalesce(v_plan, 'free')) = 'premium' AND (v_premium_until IS NULL OR v_premium_until > now()); PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_user::text, 0)); SELECT count(*) INTO v_used FROM public.company_search_usage WHERE user_id = v_user AND month_start = v_month; IF v_premium THEN RETURN jsonb_build_object('allowed', true, 'premium', true, 'used', v_used, 'limit', 3, 'message', 'Premium illimité'); END IF; IF v_used >= 3 THEN RETURN jsonb_build_object('allowed', false, 'premium', false, 'used', v_used, 'limit', 3, 'message', 'Limite mensuelle atteinte'); END IF; INSERT INTO public.company_search_usage(user_id, month_start) VALUES (v_user, v_month); RETURN jsonb_build_object('allowed', true, 'premium', false, 'used', v_used + 1, 'limit', 3, 'message', 'Recherche comptabilisée'); END; $quota$;",
    "REVOKE ALL ON FUNCTION public.consume_my_company_search() FROM PUBLIC, anon;",
    "GRANT EXECUTE ON FUNCTION public.consume_my_company_search() TO authenticated;",
    "GRANT SELECT ON public.profiles TO authenticated;",
    "CREATE TABLE public.web_cv_variants (id text PRIMARY KEY, user_id uuid NOT NULL, fields jsonb NOT NULL);",
    "ALTER TABLE public.web_cv_variants ENABLE ROW LEVEL SECURITY;",
    "CREATE POLICY own_cv_rows ON public.web_cv_variants FOR ALL TO authenticated USING (user_id = (SELECT auth.uid())) WITH CHECK (user_id = (SELECT auth.uid()));",
    "GRANT SELECT, INSERT, UPDATE, DELETE ON public.web_cv_variants TO authenticated;",
    "INSERT INTO public.web_cv_variants(id, user_id, fields) VALUES",
    "  ('premium-edit', '10000000-0000-0000-0000-000000000001', '{\"template\":\"classic\"}'),",
    "  ('free-edit', '10000000-0000-0000-0000-000000000002', '{\"template\":\"classic\"}');"
  ].join("\n");
  psql(["-c", bootstrap]);

  const cacheMigration = new URL(
    "../supabase/migrations/20261205133000_allow_service_role_company_cache_rpcs.sql",
    import.meta.url
  ).pathname;
  const cvMigration = new URL(
    "../supabase/migrations/20261129220000_align_premium_cv_template_policy_with_editor.sql",
    import.meta.url
  ).pathname;
  psql(["-f", cacheMigration]);
  psql(["-f", cvMigration]);
  const quotaCacheMigration = new URL(
    "../supabase/migrations/20261211130000_route_company_search_cache_through_server.sql",
    import.meta.url
  ).pathname;
  psql(["-f", quotaCacheMigration]);

  const legacyReadsAvailableDuringRollout = psql(["-A", "-t", "-c", [
    "SELECT bool_and(has_function_privilege('authenticated', p.oid, 'EXECUTE'))",
    "FROM pg_proc p WHERE p.oid IN (",
    "  'public.get_cached_company_search(text,text,text)'::regprocedure,",
    "  'public.get_geocoded_company_search(text,text,text)'::regprocedure,",
    "  'public.get_reusable_company_search(text,text,text)'::regprocedure",
    ")"
  ].join("\n")]).trim();
  assert.equal(legacyReadsAvailableDuringRollout, "t",
    "the additive migration preserves old clients until new app-services is deployed");
  const revokeCacheReadMigration = new URL(
    "../supabase/migrations/20261212140000_revoke_direct_company_search_cache_reads.sql",
    import.meta.url
  ).pathname;
  psql(["-f", revokeCacheReadMigration]);

  const cachePrivileges = psql(["-A", "-t", "-c", [
    "SELECT bool_and(",
    "  has_function_privilege('service_role', p.oid, 'EXECUTE')",
    "  AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')",
    "  AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')",
    ")",
    "FROM pg_proc p",
    "WHERE p.oid IN (",
    "  'public.remember_company_search(text,text,text,jsonb)'::regprocedure,",
    "  'public.remember_geocoded_company_search(text,text,text,jsonb,jsonb)'::regprocedure,",
    "  'public.remember_company_directory(text,text,text,text,text)'::regprocedure",
    ")"
  ].join("\n")]).trim();
  assert.equal(cachePrivileges, "t", "cache write grants must remain service_role-only");

  const quotaCachePrivileges = psql(["-A", "-t", "-c", [
    "SELECT has_function_privilege('service_role', 'public.get_company_search_cache_for_service(text,text,text,text)', 'EXECUTE')",
    "AND NOT has_function_privilege('authenticated', 'public.get_company_search_cache_for_service(text,text,text,text)', 'EXECUTE')",
    "AND NOT has_function_privilege('anon', 'public.get_company_search_cache_for_service(text,text,text,text)', 'EXECUTE')",
    "AND NOT has_function_privilege('authenticated', 'public.get_cached_company_search(text,text,text)', 'EXECUTE')",
    "AND NOT has_function_privilege('authenticated', 'public.get_geocoded_company_search(text,text,text)', 'EXECUTE')",
    "AND NOT has_function_privilege('authenticated', 'public.get_reusable_company_search(text,text,text)', 'EXECUTE')"
  ].join("\n")]).trim();
  assert.equal(quotaCachePrivileges, "t", "only app-services may read cache through the new RPC");
  const quotaCacheRead = psql(["-c", [
    "BEGIN;",
    "SET LOCAL ROLE service_role;",
    "SET LOCAL request.jwt.claims = '{\"role\":\"service_role\"}';",
    "SELECT count(*) FROM public.get_company_search_cache_for_service('exact', 'fixture-sector', 'Fixture City', '10');",
    "ROLLBACK;"
  ].join("\n")]);
  assert.match(quotaCacheRead, /\n\s*0\s*\n/);
  expectDenied([
    "SET ROLE authenticated;",
    "SET request.jwt.claim.role = 'authenticated';",
    "SELECT count(*) FROM public.get_company_search_cache_for_service('exact', 'fixture-sector', 'Fixture City', '10');"
  ].join("\n"), /permission denied/i);
  for (const legacyRpc of ["get_cached_company_search", "get_geocoded_company_search", "get_reusable_company_search"]) {
    expectDenied([
      "SET ROLE authenticated;",
      "SET request.jwt.claim.role = 'authenticated';",
      "SET request.jwt.claim.sub = '10000000-0000-0000-0000-000000000002';",
      `SELECT * FROM public.${legacyRpc}('fixture-sector', 'Fixture City', '10');`
    ].join("\n"), /permission denied/i);
  }

  const quotaFree = "10000000-0000-0000-0000-000000000002";
  // Use one invocation per statement and read its response once, so each successful search is counted exactly once.
  const consumeOnce = userId => psql(["-A", "-t", "-q", "-c", asUserCommit(userId,
    "SELECT (result->>'allowed') || '|' || (result->>'used') || '|' || (result->>'premium') FROM (SELECT public.consume_my_company_search() AS result) q")]).trim();
  assert.equal(consumeOnce(quotaFree), "true|1|false", "first Free search is accepted and counted");
  assert.equal(consumeOnce(quotaFree), "true|2|false", "second Free search is accepted and counted");
  assert.equal(consumeOnce(quotaFree), "true|3|false", "third Free search is accepted and counted");
  assert.equal(consumeOnce(quotaFree), "false|3|false", "fourth Free search is denied without incrementing usage");
  assert.equal(consumeOnce("10000000-0000-0000-0000-000000000004"), "true|1|false",
    "one user's quota use cannot consume another user's allowance");
  const quotaExpiredPremium = "10000000-0000-0000-0000-000000000003";
  assert.equal(consumeOnce(quotaExpiredPremium), "true|1|false", "expired Premium falls back to the Free quota");
  assert.equal(consumeOnce(quotaExpiredPremium), "true|2|false");
  assert.equal(consumeOnce(quotaExpiredPremium), "true|3|false");
  assert.equal(consumeOnce(quotaExpiredPremium), "false|3|false", "expired Premium cannot keep using the external-search allowance");
  for (let i = 0; i < 5; i++) {
    assert.equal(consumeOnce("10000000-0000-0000-0000-000000000001"), "true|0|true",
      "active Premium has no individual search counter; external provider calls remain separately budgeted");
  }
  assert.equal(psql(["-A", "-t", "-q", "-c", asUser(quotaFree,
    "SELECT count(*) FROM public.profiles WHERE id <> auth.uid()")]).trim(), "0",
    "authenticated users cannot read another user's plan when checking Premium access");
  expectDenied(asUserCommit(quotaFree,
    "UPDATE public.profiles SET plan = 'premium' WHERE id = auth.uid()"), /permission denied/i);

  const cacheWrite = [
    "BEGIN;",
    "SET LOCAL ROLE service_role;",
    "SET LOCAL request.jwt.claim.role = 'service_role';",
    "SET LOCAL request.jwt.claim.sub = '';",
    "SELECT auth.uid() IS NULL AND auth.role() = 'service_role';",
    "SELECT public.remember_company_search('fixture-sector', 'Fixture City', '10', '[{\"id\":\"7\",\"name\":\"Fixture Company\",\"city\":\"Fixture City\",\"sector\":\"fixture-sector\",\"address\":\"1 Test Street\",\"website\":\"https://example.test\",\"latitude\":46.2,\"longitude\":6.1}]'::jsonb);",
    "SELECT public.remember_geocoded_company_search('fixture-sector', 'Fixture City', '10', '[{\"id\":\"8\",\"name\":\"Fixture Company Two\",\"city\":\"Fixture City\",\"sector\":\"fixture-sector\",\"address\":\"2 Test Street\",\"website\":\"https://example.test\",\"latitude\":46.2,\"longitude\":6.1}]'::jsonb, '{\"latitude\":46.2,\"longitude\":6.1}'::jsonb);",
    "ROLLBACK;"
  ].join("\n");
  const cacheResult = psql(["-c", cacheWrite]);
  assert.match(cacheResult, /t\s*\n/);
  assert.match(cacheResult, /\n\s*1\s*\n/);
  expectDenied([
    "SET ROLE authenticated;",
    "SET request.jwt.claim.role = 'authenticated';",
    "SET request.jwt.claim.sub = '';",
    "SELECT public.remember_company_search('fixture-sector', 'Fixture City', '10', '[]'::jsonb);"
  ].join("\n"), /permission denied/i);
  expectDenied([
    "SET ROLE anon;",
    "SET request.jwt.claim.role = 'anon';",
    "SELECT public.remember_geocoded_company_search('fixture-sector', 'Fixture City', '10', '[]'::jsonb, '{}'::jsonb);"
  ].join("\n"), /permission denied/i);

  const activePremium = "10000000-0000-0000-0000-000000000001";
  const free = "10000000-0000-0000-0000-000000000002";
  const expiredPremium = "10000000-0000-0000-0000-000000000003";
  for (const [index, template] of ["classic", "elegance", "prestige", "signature"].entries()) {
    psql(["-c", asUser(activePremium,
      "INSERT INTO public.web_cv_variants(id, user_id, fields) VALUES ('premium-" + index + "', '" + activePremium + "', '{\"template\":\"" + template + "\"}')")]);
  }
  psql(["-c", asUser(free,
    "INSERT INTO public.web_cv_variants(id, user_id, fields) VALUES ('free-classic', '" + free + "', '{\"template\":\"classic\"}')")]);
  for (const [index, template] of ["elegance", "prestige", "signature", "modern", "compact"].entries()) {
    expectDenied(asUser(free,
      "INSERT INTO public.web_cv_variants(id, user_id, fields) VALUES ('free-premium-" + index + "', '" + free + "', '{\"template\":\"" + template + "\"}')"),
      /row-level security/i);
  }
  expectDenied(asUser(expiredPremium,
    "INSERT INTO public.web_cv_variants(id, user_id, fields) VALUES ('expired-premium', '" + expiredPremium + "', '{\"template\":\"signature\"}')"),
    /row-level security/i);
  expectDenied(asUser(activePremium,
    "INSERT INTO public.web_cv_variants(id, user_id, fields) VALUES ('foreign-owner', '" + free + "', '{\"template\":\"classic\"}')"),
    /row-level security/i);

  psql(["-c", asUser(activePremium,
    "UPDATE public.web_cv_variants SET fields = '{\"template\":\"prestige\"}' WHERE id = 'premium-edit'")]);
  expectDenied(asUser(free,
    "UPDATE public.web_cv_variants SET fields = '{\"template\":\"elegance\"}' WHERE id = 'free-edit'"),
    /row-level security/i);

  const cvPolicies = psql(["-A", "-t", "-c", [
    "SELECT bool_and(",
    "  pg_get_expr(polwithcheck, polrelid) LIKE '%elegance%'",
    "  AND pg_get_expr(polwithcheck, polrelid) LIKE '%prestige%'",
    "  AND pg_get_expr(polwithcheck, polrelid) LIKE '%signature%'",
    ")",
    "FROM pg_policy",
    "WHERE polrelid = 'public.web_cv_variants'::regclass",
    "  AND polname IN ('CV template requires active Premium on insert', 'CV template requires active Premium on update')"
  ].join("\n")]).trim();
  assert.equal(cvPolicies, "t");
});
