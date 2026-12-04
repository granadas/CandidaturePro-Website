import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { simulateRefreshBudget } from "../supabase/functions/job-market-refresh/simulation.mjs";

const edge = readFileSync(new URL("../supabase/functions/job-market-refresh/index.ts", import.meta.url), "utf8");

test("simulation handler exits before any credit-ledger or provider operation", () => {
  const simulation = edge.indexOf("if (simulationMode)");
  assert.ok(simulation >= 0);
  for (const laterOperation of [
    "job_market_refresh_runs?status=eq.running",
    "job_market_refresh_runs?started_at=gte.",
    "method: \"POST\"",
    "rpc/reserve_job_market_refresh_credit",
    "https://google.serper.dev/search"
  ]) {
    const position = edge.indexOf(laterOperation);
    assert.ok(position > simulation, `${laterOperation} must follow the simulation branch`);
  }
  assert.match(edge, /paidApiCalls: 0/);
  assert.match(edge, /databaseWrites: 0/);
});

test("normal, near-limit, and exhausted budgets simulate without provider usage", async () => {
  const standard = await simulateRefreshBudget("standard");
  assert.equal(standard.grantedReservations, 18);
  assert.equal(standard.monthCreditsAfter, 18);

  const near = await simulateRefreshBudget("near-limit");
  assert.equal(near.grantedReservations, 5);
  assert.equal(near.monthCreditsAfter, 100);
  assert.equal(near.blockedReservations, 13);

  const exhausted = await simulateRefreshBudget("at-limit");
  assert.equal(exhausted.grantedReservations, 0);
  assert.equal(exhausted.monthCreditsAfter, 100);
});

test("simultaneous reservations serialize at the 100-credit ceiling", async () => {
  const concurrent = await simulateRefreshBudget("concurrent");
  assert.equal(concurrent.grantedReservations, 1);
  assert.equal(concurrent.blockedReservations, 7);
  assert.equal(concurrent.monthCreditsAfter, 100);
  assert.equal(concurrent.remainingCredits, 0);
});

test("unknown scenarios are rejected", async () => {
  await assert.rejects(() => simulateRefreshBudget("unknown"), RangeError);
});
