import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const edge = readFileSync(
  new URL("../supabase/functions/app-services/index.ts", import.meta.url),
  "utf8"
);
const app = readFileSync(new URL("../app/app.js", import.meta.url), "utf8");
const migration = readFileSync(
  new URL("../supabase/migrations/20261205003000_restrict_company_cache_writers.sql", import.meta.url),
  "utf8"
);

test("shared company search cache writes happen in the trusted Edge Function", () => {
  assert.match(edge, /await callCreditRpc\("remember_geocoded_company_search"/);
  assert.match(edge, /p_companies:\s*searchResults\.companies/);
  assert.match(edge, /if \(searchResults\.companies\.length\)/);
  assert.doesNotMatch(app, /remember_geocoded_company_search/);
});

test("shared cache writer RPCs are unavailable to authenticated clients", () => {
  assert.ok(migration.includes("coalesce(auth.role(),'') <> 'service_role'"));
  assert.match(migration, /REVOKE EXECUTE ON FUNCTION public\.remember_company_search\([^;]+FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /REVOKE EXECUTE ON FUNCTION public\.remember_geocoded_company_search\([^;]+FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /REVOKE EXECUTE ON FUNCTION public\.remember_company_directory\([^;]+FROM PUBLIC, anon, authenticated/);
});

test("cache writer migration terminates both function definitions", () => {
  assert.ok(migration.includes("return v_count;\\nend;\\n$function$;"));
  assert.ok(migration.includes("end;\\n$function$;\\n\\n\\nREVOKE EXECUTE"));
});
