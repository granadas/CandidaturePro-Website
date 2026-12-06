import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";

const databaseUrl = process.env.CANDIDATURE_SQL_TEST_DATABASE_URL;

function psql(args) {
  return execFileSync("psql", [databaseUrl, "-X", "-v", "ON_ERROR_STOP=1", ...args], { encoding: "utf8" });
}

function scalar(sql) {
  return psql(["-A", "-t", "-c", sql]).trim().split(/\r?\n/)
    .map(line => line.trim()).filter(line => line && !["BEGIN", "COMMIT"].includes(line)).at(-1);
}

test("Stripe subscription RPC handles activation, renewal, failures, cancellation, deduplication, and private access", {
  skip: !databaseUrl
}, () => {
  assert.equal(psql(["-A", "-t", "-c", "select current_database()"]).trim(), "candidaturepro_sql_test",
    "refusing to alter a database not explicitly named candidaturepro_sql_test");

  const sandboxMigration = new URL("../supabase/migrations/20261127170000_complete_stripe_sandbox_billing.sql", import.meta.url).pathname;
  const liveMigration = new URL("../supabase/migrations/20261127230000_stripe_live_billing_storage.sql", import.meta.url).pathname;
  const userId = randomUUID();
  const sandboxSub = "sub_" + randomUUID().replaceAll("-", "");
  const liveSub = "sub_" + randomUUID().replaceAll("-", "");
  const price = "price_premium";
  const customer = "cus_" + randomUUID().replaceAll("-", "");

  psql(["-c", `
    DO $roles$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
    END $roles$;
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS public.profiles (id uuid PRIMARY KEY, plan text, premium_until timestamptz);
    ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
  `]);
  psql(["-f", sandboxMigration]);
  psql(["-f", liveMigration]);
  psql(["-c", `INSERT INTO auth.users(id) VALUES ('${userId}'); INSERT INTO public.profiles(id,plan) VALUES ('${userId}','free');`]);

  const sandbox = (eventId, type, status, end, cancel = false) =>
    `SELECT public.apply_stripe_sandbox_subscription_event('${eventId}','${type}',now(),'${sandboxSub}','${userId}','${customer}','${price}','${status}',${end},${cancel});`;
  const live = (eventId, status, end) =>
    `SELECT public.apply_stripe_live_subscription_event('${eventId}','customer.subscription.created',now(),'${liveSub}','${userId}','${customer}','${price}','${status}',${end},false);`;

  assert.equal(scalar(sandbox("evt_activation", "customer.subscription.created", "active", "now()+interval '30 days'")), "processed");
  assert.equal(scalar(`SELECT plan FROM public.profiles WHERE id='${userId}'`), "premium");
  assert.equal(scalar(sandbox("evt_activation", "customer.subscription.created", "active", "now()+interval '30 days'")), "duplicate");

  assert.equal(scalar(sandbox("evt_failure_grace", "customer.subscription.updated", "past_due", "now()+interval '2 days'")), "processed");
  assert.equal(scalar(`SELECT plan FROM public.profiles WHERE id='${userId}'`), "premium", "grace-period access remains bounded by the stored period");
  assert.equal(scalar(sandbox("evt_failure_expired", "customer.subscription.updated", "past_due", "now()-interval '1 second'")), "processed");
  assert.equal(scalar(`SELECT plan FROM public.profiles WHERE id='${userId}'`), "free", "expired payment failures remove Premium");

  assert.equal(scalar(sandbox("evt_payment_recovered", "customer.subscription.updated", "active", "now()+interval '30 days'")), "processed");
  assert.equal(scalar(`SELECT plan FROM public.profiles WHERE id='${userId}'`), "premium", "paid renewal restores Premium");
  assert.equal(scalar(sandbox("evt_cancel_scheduled", "customer.subscription.updated", "active", "now()+interval '30 days'", true)), "processed");
  assert.equal(scalar(`SELECT cancel_at_period_end FROM public.stripe_sandbox_subscriptions WHERE subscription_id='${sandboxSub}'`), "t");
  assert.equal(scalar(sandbox("evt_canceled", "customer.subscription.deleted", "canceled", "now()-interval '1 second'", false)), "processed");
  assert.equal(scalar(`SELECT plan FROM public.profiles WHERE id='${userId}'`), "free", "canceled subscription removes Premium after the period");

  assert.equal(scalar(live("evt_live_activation", "active", "now()+interval '30 days'")), "processed");
  assert.equal(scalar(`SELECT plan FROM public.profiles WHERE id='${userId}'`), "premium", "live Premium remains independent of sandbox cancellation");
  assert.equal(scalar(`SELECT bool_and(relrowsecurity) FROM pg_class WHERE oid IN ('public.stripe_live_events'::regclass,'public.stripe_live_subscriptions'::regclass)`), "t");
  assert.equal(scalar(`SELECT has_function_privilege('service_role','public.apply_stripe_live_subscription_event(text,text,timestamptz,text,uuid,text,text,text,timestamptz,boolean)','EXECUTE') AND NOT has_function_privilege('authenticated','public.apply_stripe_live_subscription_event(text,text,timestamptz,text,uuid,text,text,text,timestamptz,boolean)','EXECUTE')`), "t");
});
