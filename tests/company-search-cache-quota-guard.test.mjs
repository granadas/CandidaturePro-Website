import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const edge = readFileSync(new URL("../supabase/functions/app-services/index.ts", import.meta.url), "utf8");
const app = readFileSync(new URL("../app/app.js", import.meta.url), "utf8");
const migration = readFileSync(new URL("../supabase/migrations/20261211130000_route_company_search_cache_through_server.sql", import.meta.url), "utf8");
const revokeMigration = readFileSync(new URL("../supabase/migrations/20261212140000_revoke_direct_company_search_cache_reads.sql", import.meta.url), "utf8");

test("cache and provider searches both consume the account quota in app-services", () => {
  const start = edge.indexOf('if (action === "company_search")');
  const end = edge.indexOf('if (action === "job_search")', start);
  const handler = edge.slice(start, end);
  assert.match(handler, /if \(!complete\)[\s\S]*?readCompanySearchCache\("exact", payload\)/);
  assert.match(handler, /if \(cached\.length\)[\s\S]*?consumeCompanySearchQuota\(auth\)[\s\S]*?source: "cache"/);
  assert.match(handler, /providerApiCreditAvailable\(authResult\.user\.id\)[\s\S]*?consumeCompanySearchQuota\(auth\)[\s\S]*?companySearch\(/);
  assert.doesNotMatch(app, /supabaseRpc\("get_(?:cached|geocoded|reusable)_company_search"/);
});

test("service cache RPC is service-role-only, then legacy direct reads are revoked", () => {
  assert.match(migration, /current_setting\('request\.jwt\.claims', true\)[\s\S]*?->> 'role', ''\) <> 'service_role'/);
  assert.match(migration, /grant execute on function public\.get_company_search_cache_for_service\([^;]+to service_role/i);
  assert.match(migration, /keep the legacy client grants during the additive rollout phase/i);
  for (const name of ["get_cached_company_search", "get_geocoded_company_search", "get_reusable_company_search"]) {
    assert.match(revokeMigration, new RegExp(`revoke execute on function public\\.${name}\\(text, text, text\\)[\\s\\S]*?from public, anon, authenticated`, "i"));
  }
  assert.match(migration, /coalesce\(p_mode, ''\) not in \('exact', 'geocoded', 'reusable'\)/);
  assert.match(migration, /where coalesce\(d\.company_status, 'active'\) <> 'inactive'/);
  assert.match(migration, /company_blocked_emails/);
});
