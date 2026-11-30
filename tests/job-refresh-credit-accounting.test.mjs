import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const edge = readFileSync(new URL("../supabase/functions/job-market-refresh/index.ts", import.meta.url), "utf8");

test("shared global credit is reserved atomically before each Serper request", () => {
  const start = edge.indexOf("for (const sector of sectors)");
  const end = edge.indexOf("const offers =", start);
  assert.ok(start >= 0 && end > start);
  const section = edge.slice(start, end);
  const reserve = section.indexOf("reserve_job_market_refresh_credit");
  const allowed = section.indexOf("if (reserved !== true)");
  const counted = section.indexOf("credits++;");
  const dispatched = section.indexOf('await fetch("https://google.serper.dev/search"');
  assert.ok(reserve >= 0 && allowed > reserve && counted > allowed &&
    dispatched > counted);
  assert.doesNotMatch(section, /creditCheckpoint/);
});

test("stale refresh recovery retains credit checkpoints", () => {
  const start = edge.indexOf("const staleBefore =");
  const end = edge.indexOf("const month = new Date()", start);
  assert.ok(start >= 0 && end > start);
  const section = edge.slice(start, end);
  assert.match(section, /status: "failed"/);
  assert.doesNotMatch(section, /credits_used\s*:/);
});

test("refresh relies on the shared database reservation, not its private 100-credit counter", () => {
  assert.match(edge, /rpc\/reserve_job_market_refresh_credit/);
  assert.match(edge, /reserved !== true/);
  assert.match(edge, /Plafond mensuel global de 100 crédits API atteint/);
});

test("legacy offer cleanup errors cannot be reported as successful refreshes", () => {
  const start = edge.indexOf("if (found > 0) {");
  const end = edge.indexOf("const completionResponse =", start);
  assert.ok(start >= 0 && end > start);
  const cleanup = edge.slice(start, end);
  assert.match(cleanup, /const legacyDeactivationResponse = await fetch/);
  assert.match(cleanup, /if \(!legacyDeactivationResponse\.ok\)/);
  assert.match(cleanup, /throw new Error/);
});

test("malformed credit totals block paid searches", () => {
  const start = edge.indexOf("let usageRows: unknown;");
  const end = edge.indexOf("const runResponse = await fetch", start);
  assert.ok(start >= 0 && end > start);
  const section = edge.slice(start, end);
  assert.match(section, /catch \{/);
  assert.match(section, /!Array\.isArray\(usageRows\)/);
  assert.match(section, /!Number\.isSafeInteger\(row\.credits_used\)/);
  assert.match(section, /Number\(row\.credits_used\) < 0/);
  assert.match(section, /!Number\.isSafeInteger\(used\)/);
  assert.match(section, /Actualisation bloquée/);
  assert.match(section, /Math\.max\(0, 100 - used\)/);
});

test("optional offer count cannot invalidate a completed refresh or fabricate zero", () => {
  const start = edge.indexOf("const completionResponse =");
  const end = edge.indexOf('return json({ status: "completed"', start);
  assert.ok(start >= 0 && end > start);
  const section = edge.slice(start, end);
  assert.match(section, /let totalOffers: number \| null = null/);
  assert.match(section, /countResponse\.ok \? countResponse\.headers\.get/);
  assert.match(section, /Number\.isSafeInteger\(Number\(count\)\)/);
  assert.match(section, /\} catch \{/);
});

test("malformed refresh run creation response blocks all paid searches", () => {
  const start = edge.indexOf("let createdRuns: unknown;");
  const end = edge.indexOf("let credits = 0;", start);
  const provider = edge.indexOf('await fetch("https://google.serper.dev/search"');
  assert.ok(start >= 0 && end > start && provider > end);
  const section = edge.slice(start, end);
  assert.match(section, /await runResponse\.json\(\)/);
  assert.match(section, /!Array\.isArray\(createdRuns\)/);
  assert.match(section, /createdRuns\.length !== 1/);
  assert.match(section, /typeof createdRuns\[0\]\?\.id !== "string"/);
  assert.match(section, /return json\(/);
});

test("rejects malformed search inputs before creating paid refresh run", () => {
  const validation = edge.indexOf("if (requestedCity.length > 120");
  const creation = edge.indexOf('await fetch(`${url}/rest/v1/job_market_refresh_runs`, {');
  assert.ok(validation >= 0 && creation > validation);
  const section = edge.slice(validation, creation);
  assert.match(section, /requestedQuery.length > 120/);
  assert.match(section, /return json\(\{ message: "Ville ou recherche invalide/);
});

test("canonicalizes and deduplicates JobScout24 URLs before storing", () => {
  const start = edge.indexOf("const seenLinks = new Set<string>();");
  const end = edge.indexOf("if (offers.length > 0)", start);
  assert.ok(start >= 0 && end > start);
  const section = edge.slice(start, end);
  assert.match(edge, /Array\.isArray\(\(data as/);
  assert.match(section, /new URL\(item\.link\)\.pathname\.replace/);
  assert.match(section, /seenLinks\.has\(item\.link\)/);
  assert.match(section, /seenLinks\.add\(item\.link\)/);
});

test("rejects malformed Serper JSON instead of silently reporting zero offers", () => {
  const start = edge.indexOf("const data: unknown = await searchResponse.json()");
  const end = edge.indexOf("const seenLinks = new Set<string>()", start);
  assert.ok(start >= 0 && end > start);
  const section = edge.slice(start, end);
  assert.match(section, /Array\.isArray/);
  assert.match(section, /throw new Error\("Réponse Serper invalide/);
});

test("ignores malformed individual provider entries", () => {
  const start = edge.indexOf("const offers = organic");
  const end = edge.indexOf("if (offers.length > 0)", start);
  assert.ok(start >= 0 && end > start);
  const section = edge.slice(start, end);
  assert.match(section, /item !== null/);
  assert.match(section, /typeof item\.link === "string"/);
  assert.match(section, /typeof item\.title === "string"/);
});

test("only infers employer from an explicit company-city caption", () => {
  const start = edge.indexOf("function jobIdentity(");
  const end = edge.indexOf("Deno.serve(", start);
  const section = edge.slice(start, end);
  assert.match(section, /employerLocationCaption/);
  assert.match(section, /safeCaptionEmployer/);
  assert.match(section, /jobListingCompany/);
  assert.match(section, /company.*captionCompany.*jobListingCompany.*safeCaptionEmployer/);
});

test("rejects invalid refresh JSON and non-string search inputs before paid calls", () => {
  const parsing = edge.indexOf("let payload: unknown;");
  const validation = edge.indexOf("if (requestedCity.length > 120");
  const paid = edge.indexOf("const runResponse = await fetch(");
  assert.ok(parsing >= 0 && validation > parsing && paid > validation);
  const section = edge.slice(parsing, validation);
  assert.match(section, /Corps JSON invalide/);
  assert.match(section, /Array\.isArray\(payload\)/);
  assert.match(section, /typeof fields\.city !== "string"/);
  assert.match(section, /typeof fields\.query !== "string"/);
});

test("preserves existing employer and location when refreshed search omits them", () => {
  const start = edge.indexOf("const existingRows: unknown");
  const end = edge.indexOf("const storeResponse = await fetch(", start);
  assert.ok(start >= 0 && end > start);
  const section = edge.slice(start, end);
  assert.match(section, /existingByUrl\.get\(offer\.url\)/);
  assert.match(section, /previous.*company_name.*trim.*offer.*company_name.*trim/);
  assert.match(section, /offer\.location === "À vérifier"/);
  assert.match(edge, /body: JSON\.stringify\(preservedOffers\)/);
});
