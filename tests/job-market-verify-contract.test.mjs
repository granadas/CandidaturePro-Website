import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../supabase/functions/job-market-verify/index.ts", import.meta.url), "utf8");
const refreshSource = await readFile(new URL("../supabase/functions/job-market-refresh/index.ts", import.meta.url), "utf8");

test("job-market-verify requires cron secret or authenticated admin", () => {
  assert.match(source, /JOB_MARKET_CRON_SECRET/);
  assert.match(source, /JOB_MARKET_CRON_SECRET_NEXT/);
  assert.match(source, /x-job-market-secret/);
  assert.match(source, /supplied === secret/);
  assert.match(source, /\.some\(secret/);
  assert.match(source, /\/auth\/v1\/user/);
  assert.match(source, /is_admin !== true/);
  assert.match(source, /if \(req\.method !== "POST"\)/);
});

test("job-market-verify bounds work and only checks the approved HTTPS host", () => {
  assert.match(source, /limit.*< 1.*limit.*> 10/s);
  assert.match(source, /jobscout24\.ch/);
  assert.match(source, /url\.protocol === "https:"/);
  assert.match(source, /AbortSignal\.timeout\(6500\)/);
});

test("tracked verifier source contains no credential literal", () => {
  assert.doesNotMatch(source, /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\./);
  assert.doesNotMatch(source, /sb_secret_[A-Za-z0-9_-]{12,}/);
  assert.doesNotMatch(source, /JOB_MARKET_CRON_SECRET\s*[:=]\s*["'][^"'$]{16,}["']/);
});

test("both scheduled functions accept current and next cron secrets during rotation", () => {
  for (const edge of [source, refreshSource]) {
    assert.match(edge, /JOB_MARKET_CRON_SECRET_NEXT/);
    assert.match(edge, /\.some\(secret[^\n]*supplied[^\n]*secret/);
  }
});
