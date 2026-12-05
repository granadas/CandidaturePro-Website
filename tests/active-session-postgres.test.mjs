import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import test from "node:test";

const databaseUrl = process.env.CANDIDATURE_SQL_TEST_DATABASE_URL;
const execFileAsync = promisify(execFile);

function psql(args) {
  return execFileSync("psql", [databaseUrl, "-X", "-v", "ON_ERROR_STOP=1", ...args], { encoding: "utf8" });
}

function scalar(sql) {
  return psql(["-A", "-t", "-c", sql]).trim().split(/\r?\n/)
    .map(line => line.trim()).filter(line => line && !["BEGIN", "COMMIT"].includes(line)).at(-1);
}

test("active device sessions replace atomically, close conditionally, and remain server-only", { skip: !databaseUrl }, async () => {
  assert.equal(psql(["-A", "-t", "-c", "select current_database()"]).trim(), "candidaturepro_sql_test",
    "refusing to alter a database not explicitly named candidaturepro_sql_test");

  psql(["-c", `
    DO $roles$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
    END $roles$;
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $auth$
      SELECT NULLIF(current_setting('request.jwt.claim.role', true), '') $auth$;
    CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY);
    INSERT INTO auth.users(id) VALUES
      ('10000000-0000-4000-8000-000000000007'),
      ('10000000-0000-4000-8000-000000000008')
    ON CONFLICT DO NOTHING;
  `]);

  psql(["-f", new URL("../supabase/migrations/20261205180000_single_active_web_session.sql", import.meta.url).pathname]);
  const permissions = scalar(`
    SELECT bool_and(has_function_privilege('service_role', p.oid, 'EXECUTE')
      AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
      AND NOT has_function_privilege('anon', p.oid, 'EXECUTE'))
    FROM pg_proc p WHERE p.oid IN (
      'public.claim_account_active_session(uuid,uuid)'::regprocedure,
      'public.is_account_active_session(uuid,uuid)'::regprocedure,
      'public.close_account_active_session(uuid,uuid)'::regprocedure)
  `);
  assert.equal(permissions, "t");
  const tablePermissions = scalar(`
    SELECT has_table_privilege('service_role', 'public.account_active_sessions', 'SELECT,INSERT,UPDATE,DELETE')
      AND NOT has_table_privilege('authenticated', 'public.account_active_sessions', 'SELECT')
      AND NOT has_table_privilege('anon', 'public.account_active_sessions', 'SELECT')
  `);
  assert.equal(tablePermissions, "t", "the reservation table must be service-only");

  const userId = "10000000-0000-4000-8000-000000000007";
  const tokenA = "20000000-0000-4000-8000-000000000001";
  const tokenB = "20000000-0000-4000-8000-000000000002";
  const serviceCall = (sql) => [
    "BEGIN; SET LOCAL ROLE service_role; SET LOCAL request.jwt.claim.role='service_role';",
    sql,
    "COMMIT;"
  ].join("\n");

  // Two simultaneous device claims are serialized by the per-user advisory lock.
  const concurrentClaim = token => execFileAsync("psql", [databaseUrl, "-X", "-v", "ON_ERROR_STOP=1", "-c",
    serviceCall(`SELECT public.claim_account_active_session('${userId}', '${token}'); SELECT pg_sleep(0.1);`)]);
  await Promise.all([concurrentClaim(tokenA), concurrentClaim(tokenB)]);
  const activeA = scalar(serviceCall(`SELECT public.is_account_active_session('${userId}', '${tokenA}');`)) === "t";
  const activeB = scalar(serviceCall(`SELECT public.is_account_active_session('${userId}', '${tokenB}');`)) === "t";
  assert.notEqual(activeA, activeB, "exactly one of two concurrent device tokens remains active");

  const currentToken = activeA ? tokenA : tokenB;
  const replacedToken = activeA ? tokenB : tokenA;
  const reconnected = scalar(serviceCall(`SELECT public.claim_account_active_session('${userId}', '${currentToken}')->>'replaced';`));
  assert.equal(reconnected, "false", "reconnecting the active device preserves its reservation");
  const staleClose = scalar(serviceCall(`SELECT public.close_account_active_session('${userId}', '${replacedToken}');`));
  assert.equal(staleClose, "f", "a stale device cannot close the newer device reservation");
  const stillActive = scalar(serviceCall(`SELECT public.is_account_active_session('${userId}', '${currentToken}');`));
  assert.equal(stillActive, "t");
  const closed = scalar(serviceCall(`SELECT public.close_account_active_session('${userId}', '${currentToken}');`));
  assert.equal(closed, "t", "the active device can close its reservation on sign-out");

  let denied;
  try {
    psql(["-c", `SET ROLE authenticated; SET request.jwt.claim.role='authenticated'; SELECT public.claim_account_active_session('${userId}', '${tokenA}');`]);
  } catch (error) { denied = error; }
  assert.ok(denied, "authenticated clients must not call the service-only reservation RPC");
  assert.match(String(denied.stderr), /permission denied/i);
});
