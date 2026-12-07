import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import test from "node:test";

const databaseUrl = process.env.CANDIDATURE_SQL_TEST_DATABASE_URL;

function psql(args) {
  return execFileSync("psql", [databaseUrl, "-X", "-v", "ON_ERROR_STOP=1", ...args], { encoding: "utf8" });
}

function scalar(sql) {
  return psql(["-A", "-t", "-c", sql]).trim().split(/\r?\n/).at(-1);
}

function asUser(userId, sql) {
  return [
    "BEGIN;",
    "SET LOCAL ROLE authenticated;",
    "SET LOCAL request.jwt.claim.role = 'authenticated';",
    `SET LOCAL request.jwt.claim.sub = '${userId}';`,
    `${sql};`,
    "ROLLBACK;"
  ].join("\n");
}

function expectRlsDenied(sql) {
  let failure;
  try { psql(["-c", sql]); } catch (error) { failure = error; }
  assert.ok(failure, "expected the production-like policy to reject this write");
  assert.match(String(failure.stderr), /row-level security/i);
}

test("new CV policy migration reconciles the production-like Premium template drift", { skip: !databaseUrl }, () => {
  assert.equal(scalar("select current_database()"), "candidaturepro_sql_test",
    "refusing to alter a database not explicitly named candidaturepro_sql_test");

  psql(["-c", `
    DO $roles$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
    END $roles$;
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $auth$
      SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $auth$;
    CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $auth$
      SELECT NULLIF(current_setting('request.jwt.claim.role', true), '') $auth$;
    GRANT USAGE ON SCHEMA auth TO authenticated, anon, service_role;
    GRANT EXECUTE ON FUNCTION auth.uid(), auth.role() TO authenticated, anon, service_role;
    DROP TABLE IF EXISTS public.web_cv_variants CASCADE;
    DROP TABLE IF EXISTS public.profiles CASCADE;
    CREATE TABLE public.profiles (id uuid PRIMARY KEY, plan text NOT NULL, premium_until timestamptz);
    INSERT INTO public.profiles(id, plan, premium_until) VALUES
      ('30000000-0000-4000-8000-000000000001', 'premium', NULL),
      ('30000000-0000-4000-8000-000000000002', 'free', NULL),
      ('30000000-0000-4000-8000-000000000003', 'premium', now() - interval '1 day');
    CREATE TABLE public.web_cv_variants (id text PRIMARY KEY, user_id uuid NOT NULL, fields jsonb NOT NULL);
    ALTER TABLE public.web_cv_variants ENABLE ROW LEVEL SECURITY;
    CREATE POLICY "Manage own CV variants" ON public.web_cv_variants
      FOR ALL TO authenticated USING (user_id = (SELECT auth.uid()))
      WITH CHECK (user_id = (SELECT auth.uid()));
    CREATE POLICY "CV template requires active Premium on insert" ON public.web_cv_variants AS RESTRICTIVE
      FOR INSERT TO authenticated WITH CHECK (
        user_id = (SELECT auth.uid()) AND (fields->>'template' = 'classic' OR (
          fields->>'template' IN ('modern', 'compact') AND EXISTS (
            SELECT 1 FROM public.profiles p WHERE p.id=(SELECT auth.uid())
              AND lower(p.plan)='premium' AND (p.premium_until IS NULL OR p.premium_until > now())
          )
        ))
      );
    CREATE POLICY "CV template requires active Premium on update" ON public.web_cv_variants AS RESTRICTIVE
      FOR UPDATE TO authenticated USING (user_id = (SELECT auth.uid())) WITH CHECK (
        user_id = (SELECT auth.uid()) AND (fields->>'template' = 'classic' OR (
          fields->>'template' IN ('modern', 'compact') AND EXISTS (
            SELECT 1 FROM public.profiles p WHERE p.id=(SELECT auth.uid())
              AND lower(p.plan)='premium' AND (p.premium_until IS NULL OR p.premium_until > now())
          )
        ))
      );
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.web_cv_variants TO authenticated;
    GRANT SELECT ON public.profiles TO authenticated;
  `]);

  const oldPolicyMatchesProduction = scalar(`SELECT (
      pg_get_expr(polwithcheck, polrelid) LIKE '%modern%'
      AND pg_get_expr(polwithcheck, polrelid) LIKE '%compact%'
      AND pg_get_expr(polwithcheck, polrelid) NOT LIKE '%elegance%'
      AND pg_get_expr(polwithcheck, polrelid) NOT LIKE '%prestige%'
      AND pg_get_expr(polwithcheck, polrelid) NOT LIKE '%signature%'
    )::text
    FROM pg_policy WHERE polrelid='public.web_cv_variants'::regclass
      AND polname='CV template requires active Premium on insert'`);
  assert.equal(oldPolicyMatchesProduction, "true", "the fixture must begin in the observed production state");

  psql(["-f", new URL("../supabase/migrations/20261206232000_reconcile_premium_cv_template_policy.sql", import.meta.url).pathname]);

  // Seed representative rows as the database owner so UPDATE policies are
  // exercised against existing data; each role-scoped statement below rolls back.
  psql(["-c", `
    INSERT INTO public.web_cv_variants(id,user_id,fields) VALUES
      ('premium-existing','30000000-0000-4000-8000-000000000001','{"template":"classic"}'),
      ('free-existing','30000000-0000-4000-8000-000000000002','{"template":"classic"}'),
      ('expired-existing','30000000-0000-4000-8000-000000000003','{"template":"classic"}')
  `]);

  const templates = ["elegance", "prestige", "signature"];
  for (const [index, template] of templates.entries()) {
    psql(["-c", asUser("30000000-0000-4000-8000-000000000001",
      `INSERT INTO public.web_cv_variants(id,user_id,fields) VALUES ('premium-${index}','30000000-0000-4000-8000-000000000001','{"template":"${template}"}')`)]);
  }
  psql(["-c", asUser("30000000-0000-4000-8000-000000000002",
    "INSERT INTO public.web_cv_variants(id,user_id,fields) VALUES ('free-classic','30000000-0000-4000-8000-000000000002','{\"template\":\"classic\"}')")]);
  expectRlsDenied(asUser("30000000-0000-4000-8000-000000000002",
    "INSERT INTO public.web_cv_variants(id,user_id,fields) VALUES ('free-signature','30000000-0000-4000-8000-000000000002','{\"template\":\"signature\"}')"));
  expectRlsDenied(asUser("30000000-0000-4000-8000-000000000003",
    "INSERT INTO public.web_cv_variants(id,user_id,fields) VALUES ('expired-elegance','30000000-0000-4000-8000-000000000003','{\"template\":\"elegance\"}')"));

  const premiumUpdate = psql(["-c", asUser("30000000-0000-4000-8000-000000000001",
    \`UPDATE public.web_cv_variants SET fields='{"template":"signature"}'::jsonb WHERE id='premium-existing'\`)]);
  assert.match(premiumUpdate, /UPDATE 1/, "active Premium owners must be able to update to a Premium template");
  expectRlsDenied(asUser("30000000-0000-4000-8000-000000000002",
    \`UPDATE public.web_cv_variants SET fields='{"template":"signature"}'::jsonb WHERE id='free-existing'\`));
  expectRlsDenied(asUser("30000000-0000-4000-8000-000000000003",
    \`UPDATE public.web_cv_variants SET fields='{"template":"elegance"}'::jsonb WHERE id='expired-existing'\`));
  const crossOwnerUpdate = psql(["-c", asUser("30000000-0000-4000-8000-000000000001",
    "UPDATE public.web_cv_variants SET fields='{\"template\":\"signature\"}'::jsonb WHERE id='free-existing'")]);
  assert.match(crossOwnerUpdate, /UPDATE 0/, "owners must not be able to update another user's CV");

  const finalPolicy = scalar(`SELECT bool_and(
      pg_get_expr(polwithcheck, polrelid) LIKE '%elegance%'
      AND pg_get_expr(polwithcheck, polrelid) LIKE '%prestige%'
      AND pg_get_expr(polwithcheck, polrelid) LIKE '%signature%'
      AND pg_get_expr(polwithcheck, polrelid) LIKE '%modern%'
      AND pg_get_expr(polwithcheck, polrelid) LIKE '%compact%'
    )::text
    FROM pg_policy WHERE polrelid='public.web_cv_variants'::regclass
      AND polname IN ('CV template requires active Premium on insert','CV template requires active Premium on update')`);
  assert.equal(finalPolicy, "true");
});
