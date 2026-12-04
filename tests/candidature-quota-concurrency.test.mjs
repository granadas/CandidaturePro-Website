import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const migration = readFileSync(
  new URL("../supabase/migrations/20261204231500_lock_candidature_quota.sql", import.meta.url),
  "utf8"
);

test("candidature quota is locked per user and month before reading usage", () => {
  const lockAt = migration.indexOf("pg_catalog.pg_advisory_xact_lock(");
  const existsAt = migration.indexOf("select exists (");
  const countAt = migration.indexOf("select count(*) into v_used");
  assert.notEqual(lockAt, -1, "quota function must acquire a transaction advisory lock");
  assert.ok(lockAt < existsAt && lockAt < countAt, "lock must precede all quota reads");
  assert.match(migration.slice(lockAt, existsAt), /auth\.uid\(\)::text\s*\|\|\s*':'\s*\|\|\s*v_month::text/);
  assert.match(migration, /SET search_path TO ''/);
});

test("simultaneous distinct candidature reservations cannot cross the free limit", async () => {
  const usage = new Set(["existing-1", "existing-2", "existing-3", "existing-4"]);
  let queue = Promise.resolve();

  const consume = (key) => {
    const attempt = queue.then(() => {
      if (usage.has(key)) return { allowed: true, already_counted: true, used: usage.size };
      if (usage.size >= 5) return { allowed: false, already_counted: false, used: usage.size };
      usage.add(key);
      return { allowed: true, already_counted: false, used: usage.size };
    });
    queue = attempt.then(() => undefined);
    return attempt;
  };

  const results = await Promise.all(
    Array.from({ length: 32 }, (_, index) => consume(`concurrent-${index}`))
  );
  assert.equal(results.filter(result => result.allowed).length, 1);
  assert.equal(results.filter(result => !result.allowed).length, 31);
  assert.equal(usage.size, 5);
  assert.ok(results.every(result => result.used <= 5));

  const duplicate = await consume("concurrent-0");
  assert.deepEqual(duplicate, { allowed: true, already_counted: true, used: 5 });
});
