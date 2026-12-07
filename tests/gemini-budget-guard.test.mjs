import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const root = new URL("../", import.meta.url);
const helper = readFileSync(new URL("supabase/functions/_shared/gemini-budget.ts", root), "utf8");
const migration = readFileSync(new URL("supabase/migrations/20261207090000_gemini_shared_budget_guard.sql", root), "utf8");
const functions = [
  "generate-motivation-letter", "generate-interview-prep", "gemini-smart-reply",
  "generate-application-reply", "smart-reply"
].map(name => readFileSync(new URL(`supabase/functions/${name}/index.ts`, root), "utf8"));
const app = readFileSync(new URL("app/app.js", root), "utf8");

test("all five deployed Gemini functions use the shared fail-closed wrapper", () => {
  for (const source of functions) {
    assert.match(source, /import \{ budgetedGeminiFetch \} from "\.\.\/_shared\/gemini-budget\.ts"/);
    assert.equal((source.match(/budgetedGeminiFetch\(/g) || []).length, 1);
    assert.doesNotMatch(source, /await fetch\([\s\S]{0,800}generativelanguage\.googleapis\.com/);
  }
  assert.ok(helper.includes('Deno.env.get("GEMINI_AI_ENABLED") !== "true"'));
  assert.match(helper, /reserve_gemini_usage/);
  assert.match(helper, /settle_gemini_usage/);
});

test("every Gemini call is bounded and smart-reply no longer escalates output tokens on retry", () => {
  const expectedCaps = [1200, 1800, 600, 900, 1200];
  functions.forEach((source, index) => {
    assert.match(source, new RegExp(`maxOutputTokens:\\s*${expectedCaps[index]}\\b`));
  });
  assert.doesNotMatch(functions.at(-1), /maxOutputTokens:\s*attempt\s*===/);
  assert.match(migration, /max_input_bytes integer NOT NULL DEFAULT 0/);
  assert.match(migration, /max_output_tokens integer NOT NULL DEFAULT 0/);
});

test("Gemini budgets and free-user limits default to zero with the kill switch off", () => {
  assert.match(migration, /enabled boolean NOT NULL DEFAULT false/);
  assert.match(migration, /monthly_budget_micro_usd bigint NOT NULL DEFAULT 0/);
  assert.match(migration, /free_user_monthly_micro_usd bigint NOT NULL DEFAULT 0/);
  assert.match(migration, /premium_user_monthly_micro_usd bigint NOT NULL DEFAULT 0/);
  assert.match(migration, /input_price_micro_usd_per_million bigint NOT NULL DEFAULT 0/);
  assert.match(migration, /output_price_micro_usd_per_million bigint NOT NULL DEFAULT 0/);
});

test("only service_role can reserve and settle; admins alone can configure, toggle, and view alerts", () => {
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.reserve_gemini_usage\(uuid,uuid,integer,integer\) FROM PUBLIC, anon, authenticated/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.reserve_gemini_usage\(uuid,uuid,integer,integer\) TO service_role/);
  assert.match(migration, /private\.gemini_budget_admin_authorized\(\)/);
  assert.match(migration, /admin_get_gemini_budget_status/);
  assert.match(app, /admin_get_gemini_budget_status/);
  assert.match(app, /renderGeminiBudgetAlert/);
});

test("simulation serializes concurrent reservations and preserves the global ceiling", async () => {
  const ledger = { budget: 1000, used: 0, lock: Promise.resolve(), enabled: true };
  const reserve = amount => {
    const operation = ledger.lock.then(() => {
      if (!ledger.enabled || ledger.used + amount > ledger.budget) return false;
      ledger.used += amount;
      return true;
    });
    ledger.lock = operation.then(() => undefined);
    return operation;
  };
  const results = await Promise.all(Array.from({ length: 20 }, () => reserve(210)));
  assert.equal(results.filter(Boolean).length, 4);
  assert.equal(ledger.used, 840);
  assert.ok(ledger.used <= ledger.budget);
});

test("simulation charges uncertain errors and expirations at the reserved maximum", () => {
  const reservation = { amount: 210, status: "reserved", expiresAt: 0 };
  const settle = (item, usage) => {
    if (item.status === "settled") return;
    item.status = "settled";
    item.cost = usage ?? item.amount;
  };
  if (reservation.expiresAt <= Date.now()) settle(reservation, null);
  assert.equal(reservation.status, "settled");
  assert.equal(reservation.cost, 210);
  settle(reservation, 0);
  assert.equal(reservation.cost, 210, "settlement retries are idempotent");
});

test("simulation deduplicates threshold alerts and disables on reservation overrun", async () => {
  const alerts = new Set();
  const alertOnce = key => alerts.add(key);
  alertOnce("2026-12-threshold");
  alertOnce("2026-12-threshold");
  assert.equal(alerts.size, 1);
  const state = { enabled: true, reserved: 200, spent: 0 };
  const actual = 250;
  if (actual > state.reserved) state.enabled = false;
  assert.equal(state.enabled, false);
});

test("admin alert state requires an actual threshold or overrun signal", () => {
  const match = app.match(/function geminiBudgetAlertState\(rows\) \{[\s\S]*?\n  \}/);
  assert.ok(match);
  const context = vm.createContext({ Number });
  vm.runInContext(match[0], context);
  assert.equal(context.geminiBudgetAlertState([]), null);
  assert.equal(context.geminiBudgetAlertState([{ enabled: true, budget_micro_usd: 1000000, remaining_micro_usd: 200000, threshold_alert: true }]).kind, "threshold");
  assert.equal(context.geminiBudgetAlertState([{ enabled: false, budget_micro_usd: 1000000, remaining_micro_usd: 0, overrun_alert: true }]).kind, "overrun");
});

test("app-services keeps single-device session activation explicitly off", async () => {
  const source = readFileSync(new URL("../supabase/functions/app-services/index.ts", import.meta.url), "utf8");
  assert.match(source, /const SINGLE_DEVICE_SESSION_ENABLED = false;/);
  assert.doesNotMatch(source, /SINGLE_DEVICE_SESSION_ENABLED\s*=\s*Deno\.env\.get/);
});
