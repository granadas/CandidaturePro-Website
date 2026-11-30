import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const migration = readFileSync(new URL("../supabase/migrations/20261130100000_global_api_credit_reservations.sql", import.meta.url), "utf8");
const appServices = readFileSync(new URL("../supabase/functions/app-services/index.ts", import.meta.url), "utf8");
const refresh = readFileSync(new URL("../supabase/functions/job-market-refresh/index.ts", import.meta.url), "utf8");

test("both providers and offer refresh use one advisory-locked 100-credit budget", () => {
  assert.match(migration, /pg_advisory_xact_lock\(18374686473\)/);
  assert.match(migration, /v_provider_used \+ v_refresh_used \+ v_credits > 100/);
  assert.match(migration, /v_provider_used \+ v_refresh_used \+ 1 > 100/);
});

test("provider calls reserve before dispatch and stop when capacity is exhausted", () => {
  assert.match(appServices, /reserve_provider_credit_usage/);
  assert.match(appServices, /global_api_credit_available/);
  assert.doesNotMatch(appServices, /recordProviderCreditUsage/);
  const geocode = appServices.indexOf("https://api.geoapify.com/v1/geocode/search");
  const geocodeReserve = appServices.lastIndexOf('reserveProviderCreditUsage(userId, "geoapify", "geocoding")', geocode);
  assert.ok(geocodeReserve >= 0 && geocodeReserve < geocode);
  const serper = appServices.indexOf("https://google.serper.dev/search");
  const serperReserve = appServices.lastIndexOf('reserveProviderCreditUsage(userId, "serper", action)', serper);
  assert.ok(serperReserve >= 0 && serperReserve < serper);
});

test("job refresh requires a successful shared reservation before any paid Serper request", () => {
  const section = refresh.slice(refresh.indexOf("for (const sector of sectors)"),
    refresh.indexOf("const offers ="));
  assert.ok(section.indexOf("reserve_job_market_refresh_credit") <
    section.indexOf('await fetch("https://google.serper.dev/search"'));
  assert.ok(section.indexOf("reserved !== true") <
    section.indexOf('await fetch("https://google.serper.dev/search"'));
});

test("simulates concurrent reservations at the global limit without touching the live ledger", async () => {
  let used = 99;
  let queue = Promise.resolve();
  const reserve = () => {
    const run = queue.then(() => {
      if (used + 1 > 100) return false;
      used += 1;
      return true;
    });
    queue = run.then(() => undefined);
    return run;
  };
  const accepted = await Promise.all(Array.from({ length: 8 }, reserve));
  assert.equal(accepted.filter(Boolean).length, 1);
  assert.equal(used, 100);
});

test("simulates alert boundaries without modifying real credits", () => {
  const remaining = used => Math.max(0, 100 - used);
  assert.equal(remaining(79), 21);
  assert.equal(remaining(80), 20);
  assert.equal(remaining(99), 1);
  assert.equal(remaining(100), 0);
  assert.equal(remaining(103), 0);
});

test("cost estimates include refreshed Serper requests in CHF", () => {
  assert.match(migration, /cost_chf_per_credit = 0\.000840/);
  assert.match(migration, /estimated_cost_chf = coalesce\(estimated_cost_chf, 0\) \+ v_rate/);
  assert.match(migration, /Crédits API globaux/);
});
