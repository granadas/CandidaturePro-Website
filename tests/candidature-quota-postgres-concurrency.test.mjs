import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const databaseUrl = process.env.CANDIDATURE_TEST_DATABASE_URL;
const migrationPath = new URL(
  "../supabase/migrations/20261204231500_lock_candidature_quota.sql",
  import.meta.url
);

function psql(args, options = {}) {
  return execFileSync("psql", [
    databaseUrl, "-X", "-v", "ON_ERROR_STOP=1", ...args
  ], { encoding: "utf8", ...options });
}

function concurrentCall(applicationKey, userId) {
  const sql = `SET request.jwt.claim.sub = '${userId}';
WITH result AS (
  SELECT public.consume_my_candidature('${applicationKey}', NULL, NULL, NULL) AS value
)
SELECT (value->>'allowed') || ':' || (value->>'used') FROM result;`;

  return new Promise((resolve, reject) => {
    const child = spawn("psql", [
      databaseUrl, "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-c", sql
    ]);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) reject(new Error(stderr || `psql exited with ${code}`));
      else resolve(stdout.trim());
    });
  });
}

test("PostgreSQL serializes concurrent Free candidature reservations at five", {
  skip: !databaseUrl
}, async () => {
  const currentDatabase = psql(["-A", "-t", "-c", "select current_database()"]).trim();
  assert.equal(currentDatabase, "candidaturepro_test",
    "refusing to alter a database not explicitly named candidaturepro_test");

  const userId = "11111111-2222-4333-8444-555555555555";
  const setup = `
drop table if exists public.candidature_usage cascade;
drop table if exists public.profiles cascade;
drop function if exists public.consume_my_candidature(text,bigint,text,text);
create schema if not exists auth;
create or replace function auth.uid() returns uuid
language sql stable
as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create table public.profiles (
  id uuid primary key,
  plan text not null,
  premium_until timestamptz
);
create table public.candidature_usage (
  user_id uuid not null,
  month_start date not null,
  application_key text not null,
  company_id bigint,
  company_name text,
  company_city text,
  primary key(user_id, month_start, application_key)
);
insert into public.profiles(id,plan) values ('${userId}','free');
insert into public.candidature_usage(user_id,month_start,application_key)
select '${userId}',date_trunc('month',now())::date,'seed-' || n
from generate_series(1,4) n;
`;
  psql(["-c", setup]);
  psql(["-f", migrationPath.pathname]);
  assert.match(readFileSync(migrationPath, "utf8"), /pg_catalog\.pg_advisory_xact_lock/);

  const results = await Promise.all(
    Array.from({ length: 32 }, (_, index) =>
      concurrentCall(`parallel-${index}`, userId)
    )
  );
  const allowed = results.filter(result => result.startsWith("true:"));
  const denied = results.filter(result => result.startsWith("false:"));

  assert.equal(allowed.length, 1);
  assert.equal(denied.length, 31);
  assert.ok(results.every(result => Number(result.split(":")[1]) <= 5));

  const total = psql(["-A", "-t", "-c",
    `select count(*) from public.candidature_usage where user_id='${userId}'`
  ]).trim();
  assert.equal(Number(total), 5);
});
