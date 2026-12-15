import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const databaseUrl = process.env.CANDIDATURE_TEST_DATABASE_URL;
const edge = readFileSync(new URL("../supabase/functions/app-services/index.ts", import.meta.url), "utf8");
const app = readFileSync(new URL("../app/app.js", import.meta.url), "utf8");
const baseMigration = readFileSync(new URL("../supabase/migrations/20261205003000_restrict_company_cache_writers.sql", import.meta.url), "utf8");
const followupMigration = readFileSync(new URL("../supabase/migrations/20261205133000_allow_service_role_company_cache_rpcs.sql", import.meta.url), "utf8");

test("shared company cache writes happen in app-services with service_role credentials", () => {
  assert.match(edge, /await callCreditRpc\("remember_geocoded_company_search"/);
  assert.match(edge, /p_companies:\s*cacheableCompanies/);
  assert.ok(edge.includes("apikey: serviceRoleKey,"));
  assert.ok(edge.includes("Authorization: `Bearer ${serviceRoleKey}`"));
  assert.doesNotMatch(app, /remember_geocoded_company_search/);
});

test("cache writer functions remain inaccessible to user JWT roles", () => {
  for (const migration of [baseMigration, followupMigration]) {
    assert.match(migration, /coalesce\(auth\.role\(\),\s*''\) <> 'service_role'/);
  }
  assert.match(baseMigration, /REVOKE EXECUTE ON FUNCTION public\.remember_company_search\([^;]+FROM PUBLIC, anon, authenticated/);
  assert.match(baseMigration, /REVOKE EXECUTE ON FUNCTION public\.remember_geocoded_company_search\([^;]+FROM PUBLIC, anon, authenticated/);
  assert.match(baseMigration, /GRANT EXECUTE ON FUNCTION public\.remember_company_search\([^;]+TO service_role/);
  assert.match(baseMigration, /GRANT EXECUTE ON FUNCTION public\.remember_geocoded_company_search\([^;]+TO service_role/);
});

test("the service-role follow-up terminates both function definitions", () => {
  assert.match(followupMigration, /return v_count;\nend;\n\$function\$;/);
  assert.equal((followupMigration.match(/\$function\$/g) || []).length, 4);
});

test("cache-writer migrations preserve service access and revoke user access in disposable PostgreSQL", { skip: !databaseUrl }, () => {
  const psql = (args) => execFileSync("psql", [databaseUrl, "-X", "-v", "ON_ERROR_STOP=1", ...args], { encoding: "utf8" });
  assert.equal(psql(["-A", "-t", "-c", "select current_database()"]).trim(), "candidaturepro_test", "refusing to alter a database not explicitly named candidaturepro_test");
  psql(["-c", `
    create role anon;
    create role authenticated;
    create role service_role;
    create function public.remember_company_directory(text,text,text,text,text) returns boolean language sql as 'select true';
    create function public.remember_company_search(text,text,text,jsonb) returns integer language sql as 'select 0';
    create function public.remember_geocoded_company_search(text,text,text,jsonb,jsonb) returns integer language sql as 'select 0';
    grant execute on function public.remember_company_directory(text,text,text,text,text) to service_role;
    grant execute on function public.remember_company_search(text,text,text,jsonb) to service_role;
    grant execute on function public.remember_geocoded_company_search(text,text,text,jsonb,jsonb) to service_role;
  `]);
  const assertWriterPermissions = () => {
    const result = psql(["-A", "-t", "-c", `
      select bool_and(not has_function_privilege('authenticated', p.oid, 'execute')
        and not has_function_privilege('anon', p.oid, 'execute')
        and has_function_privilege('service_role', p.oid, 'execute'))::text
      from pg_proc p where p.oid in (
        'public.remember_company_search(text,text,text,jsonb)'::regprocedure,
        'public.remember_geocoded_company_search(text,text,text,jsonb,jsonb)'::regprocedure,
        'public.remember_company_directory(text,text,text,text,text)'::regprocedure)
    `]).trim();
    assert.equal(result, "true");
  };
  for (const file of [
    "../supabase/migrations/20261204233000_revoke_client_company_cache_execute.sql",
    "../supabase/migrations/20261205003000_restrict_company_cache_writers.sql",
    "../supabase/migrations/20261205133000_allow_service_role_company_cache_rpcs.sql"
  ]) {
    psql(["-f", new URL(file, import.meta.url).pathname]);
    assertWriterPermissions();
  }
});

test("a cache write failure cannot discard successful company search results", () => {
  const writeStart = edge.indexOf('if (cacheableCompanies.length) {');
  const writeEnd = edge.indexOf('return searchResults;', writeStart);
  assert.ok(writeStart >= 0 && writeEnd > writeStart);
  const writeBlock = edge.slice(writeStart, writeEnd);
  assert.match(writeBlock, /try\s*\{[\s\S]*await callCreditRpc\("remember_geocoded_company_search"/);
  assert.match(writeBlock, /catch \(error\)\s*\{[\s\S]*console\.error\("Company search completed but cache write failed"/);
});

test("company cache reads are server-side and provider results never expose unverified email contacts", () => {
  assert.doesNotMatch(app, /supabaseRpc\("get_cached_company_search"/);
  assert.doesNotMatch(app, /supabaseRpc\("get_geocoded_company_search"/);
  assert.doesNotMatch(app, /supabaseRpc\("get_reusable_company_search"/);
  assert.match(edge, /readCompanySearchCache\("exact", payload\)/);
  assert.match(edge, /source: "cache"/);
  assert.match(edge, /email: ""/);
  assert.match(app, /result\.source === "cache" \? rawCompanies/);
  assert.match(app, /companyResults = uniqueSearchableCompanies\(displayCompanies\.map\(normalizeCompany\)\)/);
});
