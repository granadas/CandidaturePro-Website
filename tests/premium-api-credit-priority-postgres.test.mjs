import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import test from "node:test";

const databaseUrl = process.env.CANDIDATURE_SQL_TEST_DATABASE_URL;
const premiumIds = Array.from({ length: 75 }, (_, i) => `50000000-0000-0000-0000-${String(i + 1).padStart(12, "0")}`);
const freeIds = Array.from({ length: 20 }, (_, i) => `50000000-0000-0000-0001-${String(i + 1).padStart(12, "0")}`);
const refreshIds = Array.from({ length: 15 }, (_, i) => `50000000-0000-0000-0002-${String(i + 1).padStart(12, "0")}`);

function psql(args) {
  return execFileSync("psql", [databaseUrl, "-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=1", ...args], { encoding: "utf8" }).trim();
}

function psqlAsync(sql) {
  return new Promise((resolve, reject) => {
    const child = spawn("psql", [databaseUrl, "-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=1", "-c", sql]);
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => stdout += chunk);
    child.stderr.setEncoding("utf8").on("data", chunk => stderr += chunk);
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve(stdout.trim()) : reject(new Error(stderr)));
  });
}

test("atomic provider and automatic reservations enforce the 70 Premium / 30 shared split", {
  skip: !databaseUrl
}, async () => {
  assert.equal(psql(["-c", "SELECT current_database()"]), "candidaturepro_sql_test",
    "refusing to alter a database not explicitly named candidaturepro_sql_test");

  psql(["-c", `DO $roles$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
  END $roles$;
  CREATE TABLE IF NOT EXISTS public.profiles (id uuid PRIMARY KEY, plan text NOT NULL DEFAULT 'free', premium_until timestamptz, is_admin boolean NOT NULL DEFAULT false);
  ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS plan text NOT NULL DEFAULT 'free';
  ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS premium_until timestamptz;
  CREATE TABLE IF NOT EXISTS public.provider_credit_rates (provider text, operation text, cost_chf_per_credit numeric, updated_at timestamptz DEFAULT now(), PRIMARY KEY(provider, operation));
  CREATE TABLE IF NOT EXISTS public.provider_credit_usage (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, user_id uuid NOT NULL, provider text NOT NULL, operation text NOT NULL, credits integer NOT NULL, estimated_cost_chf numeric NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE IF NOT EXISTS public.job_market_refresh_runs (id uuid PRIMARY KEY, credits_used integer NOT NULL DEFAULT 0, estimated_cost_chf numeric NOT NULL DEFAULT 0, started_at timestamptz NOT NULL DEFAULT now(), status text NOT NULL DEFAULT 'running');
  INSERT INTO public.provider_credit_rates(provider, operation, cost_chf_per_credit) VALUES
    ('geoapify', 'geocoding', 0), ('serper', 'company_search', 0.00084)
    ON CONFLICT (provider, operation) DO UPDATE SET cost_chf_per_credit = excluded.cost_chf_per_credit;
  INSERT INTO public.profiles(id, plan, premium_until) VALUES
    ${premiumIds.map(id => `('${id}', 'premium', NULL)`).join(",\n    ")},
    ${freeIds.map(id => `('${id}', 'free', NULL)`).join(",\n    ")}
  ON CONFLICT (id) DO UPDATE SET plan = excluded.plan, premium_until = NULL;
  INSERT INTO public.job_market_refresh_runs(id, status) VALUES
    ${refreshIds.map(id => `('${id}', 'running')`).join(",\n    ")}
  ON CONFLICT (id) DO UPDATE SET credits_used = 0, estimated_cost_chf = 0, started_at = now(), status = 'running';
  GRANT USAGE ON SCHEMA public TO service_role, authenticated, anon;
  GRANT SELECT ON public.profiles, public.provider_credit_rates, public.provider_credit_usage, public.job_market_refresh_runs TO service_role;`]);

  psql(["-f", new URL("../supabase/migrations/20261207120000_prioritize_premium_api_credit_buckets.sql", import.meta.url).pathname]);
  psql(["-c", `DELETE FROM public.provider_credit_usage WHERE user_id::text LIKE '50000000-%';
    UPDATE public.job_market_refresh_runs SET credits_used = 0, estimated_cost_chf = 0, started_at = now(), status = 'running'
    WHERE id::text LIKE '50000000-%';`]);

  const permissions = psql(["-c", `SELECT has_function_privilege('service_role', 'public.reserve_provider_credit_usage(uuid,text,text,integer)', 'EXECUTE')
    || '|' || has_function_privilege('authenticated', 'public.reserve_provider_credit_usage(uuid,text,text,integer)', 'EXECUTE')
    || '|' || has_function_privilege('authenticated', 'public.provider_api_credit_available(uuid)', 'EXECUTE')`]);
  assert.equal(permissions, "true|false|false");
  assert.equal(await psqlAsync(`SET ROLE service_role; SELECT public.provider_api_credit_available('${premiumIds[0]}')`), "t");

  const premium = await Promise.all(premiumIds.map((id, i) =>
    psqlAsync(`SET ROLE service_role; SELECT public.reserve_provider_credit_usage('${id}', 'geoapify', 'geocoding', 1)`)));
  assert.equal(premium.filter(result => result === "t").length, 70, "concurrent Premium calls must reserve at most 70 units");
  assert.equal(await psqlAsync(`SET ROLE service_role; SELECT public.provider_api_credit_available('${premiumIds[0]}')`), "f",
    "Premium preflight is exhausted at 70 while Free still has its shared pool");
  assert.equal(await psqlAsync(`SET ROLE service_role; SELECT public.provider_api_credit_available('${freeIds[0]}')`), "t");

  const sharedWork = [
    ...freeIds.map(id => psqlAsync(`SET ROLE service_role; SELECT public.reserve_provider_credit_usage('${id}', 'serper', 'company_search', 1)`)),
    ...refreshIds.map(id => psqlAsync(`SET ROLE service_role; SELECT public.reserve_job_market_refresh_credit('${id}')`)),
  ];
  const sharedResults = await Promise.all(sharedWork);
  assert.equal(sharedResults.filter(result => result === "t").length, 30, "Free and automatic work share at most 30 units");
  const [premiumUsed, sharedProviderUsed, refreshUsed] = psql(["-c", `SELECT
    (SELECT sum(credits) FROM public.provider_credit_usage WHERE budget_bucket = 'premium')::text || '|' ||
    (SELECT sum(credits) FROM public.provider_credit_usage WHERE budget_bucket = 'shared')::text || '|' ||
    (SELECT sum(credits_used) FROM public.job_market_refresh_runs WHERE id::text LIKE '50000000-%')::text`])
    .split("|").map(Number);
  assert.equal(premiumUsed, 70, "Premium remains isolated at 70 units");
  assert.equal(sharedProviderUsed + refreshUsed, 30, "Free and refresh calls share the remaining 30 units");
  assert.ok(sharedProviderUsed >= 15 && sharedProviderUsed <= 20,
    "concurrent shared-pool results may vary, but Free calls cannot exceed their 20 requests");
  assert.ok(refreshUsed >= 10 && refreshUsed <= 15,
    "concurrent shared-pool results may vary, but refresh calls cannot exceed their 15 requests");
  assert.equal(psql(["-c", `SELECT ((SELECT sum(credits) FROM public.provider_credit_usage) +
    (SELECT sum(credits_used) FROM public.job_market_refresh_runs WHERE id::text LIKE '50000000-%'))::text`]), "100");
  assert.equal(await psqlAsync(`SET ROLE service_role; SELECT public.provider_api_credit_available('${freeIds[0]}')`), "f",
    "pool exhaustion is detected before application search quota is consumed");

  psql(["-c", `DELETE FROM public.provider_credit_usage WHERE user_id::text LIKE '50000000-%';
    UPDATE public.job_market_refresh_runs SET credits_used = 0, estimated_cost_chf = 0, started_at = now(), status = 'running'
    WHERE id::text LIKE '50000000-%';
    INSERT INTO public.provider_credit_usage(user_id, provider, operation, credits, estimated_cost_chf, budget_bucket, created_at)
    VALUES ('${premiumIds[0]}', 'geoapify', 'geocoding', 70, 0, 'premium', date_trunc('month', now()) - interval '1 month');`]);
  assert.equal(await psqlAsync(`SET ROLE service_role; SELECT public.reserve_provider_credit_usage('${premiumIds[1]}', 'geoapify', 'geocoding', 1)`), "t",
    "previous-month usage must not consume the new month's Premium allocation");
  assert.equal(psql(["-c", `SELECT count(*)::text || '|' || sum(credits)::text FROM public.provider_credit_usage
    WHERE created_at >= date_trunc('month', now()) AND budget_bucket = 'premium'`]), "1|1");
});
