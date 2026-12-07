import test from 'node:test';
import assert from 'node:assert/strict';

// Small deterministic model of the proposed shared-lock allocation contract.
// It makes no provider or database calls and does not change the live 100-unit cap.
class CreditLedger {
  constructor(limit, premiumReserve) {
    this.limit = limit;
    this.premiumReserve = premiumReserve;
    this.used = 0;
    this.rows = new Map();
    this.lock = Promise.resolve();
  }

  async reserve(id, tier, units) {
    let unlock;
    const previous = this.lock;
    this.lock = new Promise((resolve) => { unlock = resolve; });
    await previous;
    try {
      if (this.rows.has(id)) return this.rows.get(id).allowed;
      const lowerTierLimit = this.limit - this.premiumReserve;
      const ceiling = tier === 'premium' ? this.limit : lowerTierLimit;
      const allowed = Number.isInteger(units) && units > 0 && this.used + units <= ceiling;
      this.rows.set(id, { tier, units: allowed ? units : 0, allowed });
      if (allowed) this.used += units;
      return allowed;
    } finally { unlock(); }
  }
}

test('concurrent mixed-priority reservations never exceed the global 100-unit ceiling', async () => {
  const ledger = new CreditLedger(100, 25);
  const results = await Promise.all(Array.from({ length: 250 }, (_, i) =>
    ledger.reserve(`req-${i}`, i % 3 === 0 ? 'premium' : 'free', 1)));
  assert.equal(ledger.used, 100);
  assert.equal(results.filter(Boolean).length, 100);
});

test('free and automatic work cannot spend a protected Premium reserve', async () => {
  const ledger = new CreditLedger(100, 25);
  const lower = await Promise.all(Array.from({ length: 90 }, (_, i) =>
    ledger.reserve(`free-${i}`, 'free', 1)));
  assert.equal(lower.filter(Boolean).length, 75);
  assert.equal(ledger.used, 75);
  assert.equal(await ledger.reserve('refresh-overflow', 'automatic', 1), false);
  assert.equal(await ledger.reserve('premium-reserved-unit', 'premium', 1), true);
  assert.equal(ledger.used, 76);
});

test('premium can use shared capacity up to the unchanged global ceiling', async () => {
  const ledger = new CreditLedger(100, 25);
  for (let i = 0; i < 75; i++) assert.equal(await ledger.reserve(`low-${i}`, 'free', 1), true);
  const premium = await Promise.all(Array.from({ length: 40 }, (_, i) =>
    ledger.reserve(`premium-${i}`, 'premium', 1)));
  assert.equal(premium.filter(Boolean).length, 25);
  assert.equal(ledger.used, 100);
});

test('idempotent retries cannot double-reserve and the unused reserve is not lent', async () => {
  const ledger = new CreditLedger(100, 20);
  assert.equal(await ledger.reserve('once', 'free', 5), true);
  assert.equal(await ledger.reserve('once', 'free', 5), true);
  assert.equal(ledger.used, 5);
  for (let i = 0; i < 75; i++) assert.equal(await ledger.reserve(`f-${i}`, 'free', 1), true);
  assert.equal(await ledger.reserve('free-borrow-attempt', 'free', 1), false);
  assert.equal(ledger.used, 80);
});

test('invalid reservations are rejected without consuming units', async () => {
  const ledger = new CreditLedger(100, 10);
  assert.equal(await ledger.reserve('zero', 'premium', 0), false);
  assert.equal(await ledger.reserve('fraction', 'premium', 1.5), false);
  assert.equal(ledger.used, 0);
});
