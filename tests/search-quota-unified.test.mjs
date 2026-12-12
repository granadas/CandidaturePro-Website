import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const edge = readFileSync(new URL("../supabase/functions/app-services/index.ts", import.meta.url), "utf8");

test("company search and paid internet lookups share one three-search monthly quota", () => {
  const quotaCalls = edge.match(/consumeCompanySearchQuota\(auth\)/g) ?? [];
  assert.equal(quotaCalls.length, 3, "cache hits, provider searches, and paid internet lookups must use the shared quota RPC");
  const companySearch = edge.slice(edge.indexOf('if (action === "company_search")'), edge.indexOf('if (action === "job_search")'));
  assert.match(companySearch, /readCompanySearchCache\("exact", payload\)/);
  assert.match(companySearch, /const quota = await consumeCompanySearchQuota\(auth\)/);
  assert.match(companySearch, /source: "cache"/);
  assert.match(companySearch, /source: "internet"/);
  const paidLookup = edge.slice(
    edge.indexOf('if (["official_website", "career_page", "identify_address", "discover_contact"]'),
    edge.indexOf('return json({ message: "Action non prise en charge."')
  );
  assert.match(paidLookup, /const quota = await consumeCompanySearchQuota\(auth\)/);
  assert.match(paidLookup, /if \(!quota\.allowed\)/);
  assert.match(paidLookup, /}, 403\)/);
  assert.match(edge, /rest\/v1\/rpc\/consume_my_company_search/);
});
