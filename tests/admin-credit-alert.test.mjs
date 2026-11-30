import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

const app = readFileSync(new URL("../app/app.js", import.meta.url), "utf8");
const match = app.match(/function creditAlertState\([\s\S]*?\n  }(?=\n\n  function renderCreditAlert)/);
assert.ok(match, "credit alert simulator must be present");
const context = vm.createContext({});
vm.runInContext(match[0], context);
const creditAlertState = context.creditAlertState;
const providerRows = [
  { category: "provider", label: "Geoapify", credits: 56 },
  { category: "provider", label: "Serper", credits: 9 },
  { category: "summary", label: "Crédits API globaux", credits: 79 }
];

test("aggregates every recorded API provider and the job refresh ledger", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(creditAlertState(providerRows, [{ month_credits_used: 14 }]))),
    { used: 79, remaining: 21, providers: [{ label: "Geoapify", credits: 56 }, { label: "Serper", credits: 9 }], refresh: 14 });
});

test("simulates no alert above the 20 percent threshold", () => {
  assert.equal(creditAlertState(providerRows, [{ month_credits_used: 14 }]).remaining > 20, true);
});

test("simulates alert at exactly 20 percent remaining", () => {
  const exactly20 = providerRows.map(row => ({ ...row }));
  exactly20.find(row => row.category === "summary").credits = 80;
  assert.equal(creditAlertState(exactly20, [{ month_credits_used: 15 }]).remaining, 20);
});

test("simulates alert below threshold and clamps exhausted budget to zero", () => {
  const below = providerRows.map(row => ({ ...row }));
  below.find(row => row.category === "summary").credits = 81;
  assert.equal(creditAlertState(below, [{ month_credits_used: 16 }]).remaining, 19);
  const exhausted = providerRows.map(row => ({ ...row }));
  exhausted.find(row => row.category === "summary").credits = 103;
  assert.equal(creditAlertState(exhausted, [{ month_credits_used: 38 }]).remaining, 0);
});

test("malformed or missing ledger totals fail closed", () => {
  assert.equal(creditAlertState(providerRows, []), null);
  assert.equal(creditAlertState([{ category: "summary", label: "Crédits API globaux", credits: -1 }],
    [{ month_credits_used: 0 }]), null);
});
