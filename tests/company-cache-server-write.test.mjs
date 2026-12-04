import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const databaseUrl = process.env.CANDIDATURE_TEST_DATABASE_URL;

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
  assert.ok(migration.includes("return v_count;\nend;\n$function$;"));
  assert.ok(migration.includes("end;\n$function$;\n\n\nREVOKE EXECUTE"));
});


test("cache-writer migration applies and revokes authenticated execution in disposable PostgreSQL", {
  skip: !databaseUrl
}, () => {
  const psql = (args) => execFileSync("psql", [
    databaseUrl, "-X", "-v", "ON_ERROR_STOP=1", ...args
  ], { encoding: "utf8" });
  const database = psql(["-A", "-t", "-c", "select current_database()"]).trim();
  assert.equal(database, "candidaturepro_test",
    "refusing to alter a database not explicitly named candidaturepro_test");

  psql(["-c", `
    create role anon;
    create role authenticated;
    create role service_role;
    create function public.remember_company_directory(text,text,text,text,text)
      returns boolean language sql as 'select true';
  `]);
  psql(["-f", new URL(
    "../supabase/migrations/20261205003000_restrict_company_cache_writers.sql",
    import.meta.url
  ).pathname]);

  const permissions = psql(["-A", "-t", "-c", `
    select bool_and(
      not has_function_privilege('authenticated', p.oid, 'execute')
      and not has_function_privilege('anon', p.oid, 'execute')
      and has_function_privilege('service_role', p.oid, 'execute')
    )::text
    from pg_proc p
    where p.oid in (
      'public.remember_company_search(text,text,text,jsonb)'::regprocedure,
      'public.remember_geocoded_company_search(text,text,text,jsonb,jsonb)'::regprocedure,
      'public.remember_company_directory(text,text,text,text,text)'::regprocedure
    )
  `]).trim();
  assert.equal(permissions, "true");
});
