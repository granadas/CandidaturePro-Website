import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import test from "node:test";

const databaseUrl = process.env.CANDIDATURE_SQL_TEST_DATABASE_URL;
const adminId = "40000000-0000-0000-0000-000000000001";
const userIds = Array.from({ length: 12 }, (_, i) => `40000000-0000-0000-0000-${String(i + 2).padStart(12, "0")}`);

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

function serviceCall(sql) {
  return psql(["-c", `SET ROLE service_role; ${sql};`]);
}

function setBudget(premiumLimit = 1000, monthlyLimit = 1000) {
  psql(["-c", `SET request.jwt.claim.sub = '${adminId}';
    SELECT public.admin_configure_gemini_budget(${monthlyLimit}, ${premiumLimit}, 1000000, 0, 1000000, 1000000, 1000, 100, 2);
    SELECT public.admin_set_gemini_ai_enabled(true);`]);
}

function resetLedger() {
  psql(["-c", `DELETE FROM private.gemini_budget_reservations;
    DELETE FROM private.gemini_budget_alerts;`]);
}

function reserveSql(reservationId, userId) {
  return `SELECT public.reserve_gemini_usage('${reservationId}', '${userId}', 100, 10)->>'allowed'`;
}

test("Gemini shared budget RPCs are atomic and service-only in an isolated PostgreSQL database", {
  skip: !databaseUrl
}, async () => {
  const dbName = psql(["-c", "SELECT current_database()"]);
  assert.equal(dbName, "candidaturepro_sql_test", "refusing to alter a database not explicitly named candidaturepro_sql_test");

  psql(["-c", `DO $roles$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
  END $roles$;
  CREATE SCHEMA IF NOT EXISTS auth;
  CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $auth$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $auth$;
  CREATE TABLE IF NOT EXISTS public.profiles (id uuid PRIMARY KEY, plan text NOT NULL DEFAULT 'free', premium_until timestamptz, is_admin boolean NOT NULL DEFAULT false);
  ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS plan text NOT NULL DEFAULT 'free';
  ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS premium_until timestamptz;
  ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS is_admin boolean NOT NULL DEFAULT false;
  INSERT INTO public.profiles(id, plan, premium_until, is_admin) VALUES
    ('${adminId}', 'free', NULL, true),
    ${userIds.map(id => `('${id}', 'premium', NULL, false)`).join(",\n    ")}
  ON CONFLICT (id) DO UPDATE SET plan = excluded.plan, premium_until = NULL, is_admin = excluded.is_admin;
  GRANT USAGE ON SCHEMA public, auth TO authenticated, anon, service_role;
  GRANT SELECT ON public.profiles TO authenticated, service_role;
  GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated, anon, service_role;`]);

  const migration = new URL("../supabase/migrations/20261207090000_gemini_shared_budget_guard.sql", import.meta.url).pathname;
  psql(["-f", migration]);
  assert.equal(psql(["-c", `SELECT enabled::text || '|' || monthly_budget_micro_usd::text || '|' ||
    monthly_budget_micro_chf::text || '|' || premium_user_monthly_micro_usd::text || '|' ||
    premium_user_monthly_micro_chf::text || '|' || usd_per_chf_micro::text || '|' ||
    alert_threshold_percent::text FROM private.gemini_budget_config WHERE singleton`]),
    "false|8500000|10000000|850000|1000000|850000|80",
    "10 CHF is conservatively preconfigured at USD 0.85/CHF, with Gemini disabled and a 20%-remaining alert");
  resetLedger();
  psql(["-c", `UPDATE private.gemini_budget_config SET enabled = false, monthly_budget_micro_usd = 0,
    free_user_monthly_micro_usd = 0, premium_user_monthly_micro_usd = 0,
    input_price_micro_usd_per_million = 0, output_price_micro_usd_per_million = 0,
    max_input_bytes = 0, max_output_tokens = 0, input_token_safety_multiplier = 2 WHERE singleton;`]);

  const defaultDenied = JSON.parse(serviceCall(`SELECT public.reserve_gemini_usage('40000000-0000-0000-0000-000000000099', '${userIds[0]}', 100, 10)`));
  assert.equal(defaultDenied.allowed, false, "the migration default must reject provider spend");
  const privileges = psql(["-c", `SELECT has_function_privilege('service_role', 'public.reserve_gemini_usage(uuid,uuid,integer,integer)', 'EXECUTE')
    || '|' || has_function_privilege('authenticated', 'public.reserve_gemini_usage(uuid,uuid,integer,integer)', 'EXECUTE')`]);
  assert.equal(privileges, "true|false");

  setBudget(420, 1000);
  resetLedger();
  const perUser = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    psqlAsync(`SET ROLE service_role; ${reserveSql(`40000000-0000-0000-0001-${String(i + 1).padStart(12, "0")}`, userIds[0])};`)
  ));
  assert.equal(perUser.filter(value => value === "true").length, 2, "per-user Premium allowance must be reserved atomically");

  setBudget(1000, 1000);
  resetLedger();
  const global = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    psqlAsync(`SET ROLE service_role; ${reserveSql(`40000000-0000-0000-0002-${String(i + 1).padStart(12, "0")}`, userIds[i])};`)
  ));
  assert.equal(global.filter(value => value === "true").length, 4, "global monetary budget must serialize across users");
  const alertState = psql(["-c", `SET request.jwt.claim.sub = '${adminId}';
    SELECT threshold_alert || '|' || overrun_alert FROM public.admin_get_gemini_budget_status()`]);
  assert.equal(alertState, "true|false", "threshold alert is persisted when 80% of budget is committed");

  resetLedger();
  const expiredId = "40000000-0000-0000-0003-000000000001";
  serviceCall(`SELECT public.reserve_gemini_usage('${expiredId}', '${userIds[0]}', 100, 10)`);
  psql(["-c", `UPDATE private.gemini_budget_reservations SET expires_at = now() - interval '1 second' WHERE reservation_id = '${expiredId}'`]);
  serviceCall(`SELECT public.reserve_gemini_usage('40000000-0000-0000-0003-000000000002', '${userIds[1]}', 100, 10)`);
  assert.equal(psql(["-c", `SELECT status || '|' || outcome || '|' || (settled_micro_usd = estimated_micro_usd)::text
    FROM private.gemini_budget_reservations WHERE reservation_id = '${expiredId}'`]), "settled|expired_uncertain|true");

  resetLedger();
  const errorId = "40000000-0000-0000-0003-000000000003";
  serviceCall(`SELECT public.reserve_gemini_usage('${errorId}', '${userIds[0]}', 100, 10)`);
  const errorSettle = JSON.parse(serviceCall(`SELECT public.settle_gemini_usage('${errorId}', NULL, NULL, false)`));
  assert.equal(errorSettle.settled_micro_usd, 210, "provider errors consume the full reservation conservatively");
  const repeated = JSON.parse(serviceCall(`SELECT public.settle_gemini_usage('${errorId}', 1, 1, true)`));
  assert.equal(repeated.idempotent, true, "settlement retries are idempotent");

  resetLedger();
  const overrunId = "40000000-0000-0000-0003-000000000004";
  serviceCall(`SELECT public.reserve_gemini_usage('${overrunId}', '${userIds[0]}', 100, 10)`);
  const overrun = JSON.parse(serviceCall(`SELECT public.settle_gemini_usage('${overrunId}', 1000000, 10, true)`));
  assert.equal(overrun.overrun, true);
  assert.equal(psql(["-c", "SELECT enabled::text FROM private.gemini_budget_config WHERE singleton"]), "false",
    "an actual-cost overrun must trigger the emergency disable");
  const finalStatus = psql(["-c", `SET request.jwt.claim.sub = '${adminId}';
    SELECT threshold_alert || '|' || overrun_alert FROM public.admin_get_gemini_budget_status()`]);
  assert.equal(finalStatus, "true|true");

  resetLedger();
  setBudget(420, 210);
  const priorMonthId = "40000000-0000-0000-0004-000000000001";
  psql(["-c", `INSERT INTO private.gemini_budget_reservations(
      reservation_id, month_start, user_id, estimated_micro_usd, settled_micro_usd, status,
      input_price_micro_usd_per_million, output_price_micro_usd_per_million,
      input_token_safety_multiplier, expires_at, settled_at, outcome
    ) VALUES ('${priorMonthId}', date_trunc('month', now() - interval '1 month')::date,
      '${userIds[0]}', 210, 210, 'settled', 1000000, 1000000, 2, now(), now(), 'settled_usage')`]);
  const firstInNewMonth = JSON.parse(serviceCall(`SELECT public.reserve_gemini_usage('40000000-0000-0000-0004-000000000002', '${userIds[1]}', 100, 10)`));
  assert.equal(firstInNewMonth.allowed, true, "previous-month spend must not consume the new month's budget");
  assert.equal(psql(["-c", `SELECT count(*)::text || '|' || sum(coalesce(settled_micro_usd, estimated_micro_usd))::text
    FROM private.gemini_budget_reservations WHERE month_start = date_trunc('month', timezone('UTC', now()))::date`]), "1|210");
});
