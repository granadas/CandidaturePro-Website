import test from 'node:test';
import assert from 'node:assert/strict';

// Small deterministic model of the proposed shared-lock allocation contract.
// It makes no provider or database calls and does not change the live 100-unit cap.
class CreditLedger {
  constructor(limit = 100, premiumLimit = 70, sharedLimit = 30) {
    this.limit = limit;
    this.premiumLimit = premiumLimit;
    this.sharedLimit = sharedLimit;
    this.used = { premium: 0, shared: 0 };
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
      const bucket = tier === 'premium' ? 'premium' : 'shared';
      const bucketLimit = bucket === 'premium' ? this.premiumLimit : this.sharedLimit;
      const globalUsed = this.used.premium + this.used.shared;
      const allowed = Number.isInteger(units) && units > 0 &&
        this.used[bucket] + units <= bucketLimit && globalUsed + units <= this.limit;
      this.rows.set(id, { tier, units: allowed ? units : 0, allowed });
      if (allowed) this.used[bucket] += units;
      return allowed;
    } finally { unlock(); }
  }
}

test('concurrent Premium and shared reservations enforce 70/30 and never exceed 100', async () => {
  const ledger = new CreditLedger();
  const results = await Promise.all(Array.from({ length: 200 }, (_, i) =>
    ledger.reserve(`req-${i}`, i % 2 === 0 ? 'premium' : 'free', 1)));
  assert.equal(ledger.used.premium, 70);
  assert.equal(ledger.used.shared, 30);
  assert.equal(ledger.used.premium + ledger.used.shared, 100);
  assert.equal(results.filter(Boolean).length, 100);
});

test('Free and automatic work share 30 units and cannot spend Premium’s 70-unit pool', async () => {
  const ledger = new CreditLedger();
  const lower = await Promise.all(Array.from({ length: 45 }, (_, i) =>
    ledger.reserve(`free-${i}`, 'free', 1)));
  assert.equal(lower.filter(Boolean).length, 30);
  assert.equal(ledger.used.shared, 30);
  assert.equal(await ledger.reserve('refresh-overflow', 'automatic', 1), false);
  assert.equal(ledger.used.shared, 30);
  assert.equal(ledger.used.premium, 0);
});

test('Premium can use its 70 units while the 30 shared units remain distinct', async () => {
  const ledger = new CreditLedger();
  for (let i = 0; i < 20; i++) assert.equal(await ledger.reserve(`free-${i}`, 'free', 1), true);
  const premium = await Promise.all(Array.from({ length: 80 }, (_, i) =>
    ledger.reserve(`premium-${i}`, 'premium', 1)));
  assert.equal(premium.filter(Boolean).length, 70);
  assert.equal(ledger.used.shared, 20);
  assert.equal(ledger.used.premium, 70);
  assert.equal(ledger.used.premium + ledger.used.shared, 90);
});

test('idempotent retries cannot double-reserve and the unused reserve is not lent', async () => {
  const ledger = new CreditLedger();
  assert.equal(await ledger.reserve('once', 'free', 5), true);
  assert.equal(await ledger.reserve('once', 'free', 5), true);
  assert.equal(ledger.used.shared, 5);
  for (let i = 0; i < 25; i++) assert.equal(await ledger.reserve(`f-${i}`, 'free', 1), true);
  assert.equal(await ledger.reserve('free-borrow-attempt', 'free', 1), false);
  assert.equal(ledger.used.shared, 30);
  assert.equal(ledger.used.premium, 0);
});

test('invalid reservations are rejected without consuming units', async () => {
  const ledger = new CreditLedger();
  assert.equal(await ledger.reserve('zero', 'premium', 0), false);
  assert.equal(await ledger.reserve('fraction', 'premium', 1.5), false);
  assert.deepEqual(ledger.used, { premium: 0, shared: 0 });
});

test('a new calendar month starts fresh without carrying unused allowance as extra budget', async () => {
  const months = new Map();
  const ledgerFor = month => {
    if (!months.has(month)) months.set(month, new CreditLedger());
    return months.get(month);
  };
  const december = ledgerFor('2026-12');
  for (let i = 0; i < 30; i++) await december.reserve(`d-${i}`, 'automatic', 1);
  assert.equal(december.used.shared, 30);
  const january = ledgerFor('2027-01');
  assert.equal(await january.reserve('january-free', 'free', 1), true);
  assert.equal(january.used.shared, 1);
  assert.equal(december.used.shared, 30, 'prior-month accounting remains historical');
});
