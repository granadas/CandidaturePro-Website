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
  const isolationMigration = new URL("../supabase/migrations/20261206210000_isolate_stripe_sandbox_entitlements.sql", import.meta.url).pathname;
  const userId = randomUUID();
  const fakeSandboxUserId = randomUUID();
  const sandboxSub = "sub_" + randomUUID().replaceAll("-", "");
  const fakeSandboxSub = "sub_" + randomUUID().replaceAll("-", "");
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
  psql(["-f", isolationMigration]);
  psql(["-c", `INSERT INTO auth.users(id) VALUES ('${userId}'); INSERT INTO public.profiles(id,plan) VALUES ('${userId}','free');`]);

  const sandbox = (eventId, type, status, end, cancel = false, sandboxUserId = userId, subscriptionId = sandboxSub) =>
    `SELECT public.apply_stripe_sandbox_subscription_event('${eventId}','${type}',now(),'${subscriptionId}','${sandboxUserId}','${customer}','${price}','${status}',${end},${cancel});`;
  const live = (eventId, status, end) =>
    `SELECT public.apply_stripe_live_subscription_event('${eventId}','customer.subscription.created',now(),'${liveSub}','${userId}','${customer}','${price}','${status}',${end},false);`;

  assert.equal(scalar(sandbox("evt_fake_activation", "customer.subscription.created", "active", "now()+interval '30 days'", false, fakeSandboxUserId, fakeSandboxSub)), "processed");
  assert.equal(scalar(`SELECT count(*) FROM public.stripe_sandbox_subscriptions WHERE subscription_id='${fakeSandboxSub}' AND user_id='${fakeSandboxUserId}' AND status='active'`), "1",
    "a fictitious account can be stored in sandbox tables without an auth/profile row");

  assert.equal(scalar(sandbox("evt_activation", "customer.subscription.created", "active", "now()+interval '30 days'")), "processed");
  assert.equal(scalar(`SELECT plan FROM public.profiles WHERE id='${userId}'`), "free",
    "sandbox activation must not change production Premium or quota state");
  assert.equal(scalar(sandbox("evt_activation", "customer.subscription.created", "active", "now()+interval '30 days'")), "duplicate");
  assert.equal(scalar(`SELECT plan FROM public.profiles WHERE id='${userId}'`), "free", "duplicate sandbox events never change profile rights");

  assert.equal(scalar(sandbox("evt_failuregrace", "customer.subscription.updated", "past_due", "now()+interval '2 days'")), "processed");
  assert.equal(scalar(`SELECT status FROM public.stripe_sandbox_subscriptions WHERE subscription_id='${sandboxSub}'`), "past_due",
    "the sandbox table reflects a payment failure during the grace period");
  assert.equal(scalar(`SELECT plan FROM public.profiles WHERE id='${userId}'`), "free", "sandbox grace periods do not grant production Premium");
  assert.equal(scalar(sandbox("evt_failureexpired", "customer.subscription.updated", "past_due", "now()-interval '1 second'")), "processed");
  assert.equal(scalar(`SELECT status FROM public.stripe_sandbox_subscriptions WHERE subscription_id='${sandboxSub}'`), "past_due",
    "an expired sandbox failure remains recorded as test state");

  assert.equal(scalar(sandbox("evt_paymentrecovered", "customer.subscription.updated", "active", "now()+interval '30 days'")), "processed");
  assert.equal(scalar(`SELECT status FROM public.stripe_sandbox_subscriptions WHERE subscription_id='${sandboxSub}'`), "active",
    "a successful sandbox renewal restores the simulated subscription state");
  assert.equal(scalar(`SELECT plan FROM public.profiles WHERE id='${userId}'`), "free", "sandbox renewal never grants production Premium");
  assert.equal(scalar(sandbox("evt_cancelscheduled", "customer.subscription.updated", "active", "now()+interval '30 days'", true)), "processed");
  assert.equal(scalar(`SELECT cancel_at_period_end FROM public.stripe_sandbox_subscriptions WHERE subscription_id='${sandboxSub}'`), "t");
  assert.equal(scalar(sandbox("evt_canceled", "customer.subscription.deleted", "canceled", "now()-interval '1 second'", false)), "processed");
  assert.equal(scalar(`SELECT plan FROM public.profiles WHERE id='${userId}'`), "free", "sandbox cancellation does not edit production profile state");

  assert.equal(scalar(live("evt_liveactivation", "active", "now()+interval '30 days'")), "processed");
  assert.equal(scalar(`SELECT plan FROM public.profiles WHERE id='${userId}'`), "premium", "live Premium is derived from live subscriptions");
  assert.equal(scalar(sandbox("evt_late_sandbox", "customer.subscription.updated", "unpaid", "now()+interval '30 days'")), "processed");
  assert.equal(scalar(`SELECT plan FROM public.profiles WHERE id='${userId}'`), "premium",
    "later sandbox failures cannot revoke or otherwise change a live entitlement");
  assert.equal(scalar(`SELECT bool_and(relrowsecurity) FROM pg_class WHERE oid IN ('public.stripe_live_events'::regclass,'public.stripe_live_subscriptions'::regclass)`), "t");
  assert.equal(scalar(`SELECT bool_and(relrowsecurity) FROM pg_class WHERE oid IN ('public.stripe_sandbox_events'::regclass,'public.stripe_sandbox_subscriptions'::regclass)`), "t");
  assert.equal(scalar(`SELECT has_function_privilege('service_role','public.apply_stripe_live_subscription_event(text,text,timestamptz,text,uuid,text,text,text,timestamptz,boolean)','EXECUTE') AND NOT has_function_privilege('authenticated','public.apply_stripe_live_subscription_event(text,text,timestamptz,text,uuid,text,text,text,timestamptz,boolean)','EXECUTE')`), "t");
  assert.equal(scalar(`SELECT has_function_privilege('service_role','public.apply_stripe_sandbox_subscription_event(text,text,timestamptz,text,uuid,text,text,text,timestamptz,boolean)','EXECUTE') AND NOT has_function_privilege('authenticated','public.apply_stripe_sandbox_subscription_event(text,text,timestamptz,text,uuid,text,text,text,timestamptz,boolean)','EXECUTE')`), "t");
});
