import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const source = readFileSync(
  new URL("../supabase/functions/app-services/index.ts", import.meta.url),
  "utf8"
);
const start = source.indexOf("function filterSharedCacheEligibleCompanies(");
const end = source.indexOf("\n}", start) + 2;
assert.ok(start >= 0 && end > start, "shared-cache provenance filter must exist");
const filterSharedCacheEligibleCompanies = vm.runInNewContext(
  source.slice(start, end).replace("(companies: any[])", "(companies)") + "; filterSharedCacheEligibleCompanies"
);

test("only Geoapify candidates enter the shared cache and origin metadata is stripped", () => {
  const eligible = filterSharedCacheEligibleCompanies([
    { name: "Geo company", dataProvenance: "geoapify" },
    { name: "Serper Places result", dataProvenance: "serper" },
    { name: "Serper web result", dataProvenance: "serper" },
    { name: "Unmarked candidate" }
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(eligible)), [
    { name: "Geo company" }
  ]);
});

test("provider provenance is attached and the shared RPC receives filtered results", () => {
  assert.match(source, /dataProvenance:\s*"geoapify"/);
  assert.match(source, /dataProvenance:\s*"serper"/);
  assert.match(source, /p_companies:\s*cacheableCompanies\b/);
  assert.doesNotMatch(source, /p_companies:\s*searchResults\.companies/);
  assert.match(source, /filterSharedCacheEligibleCompanies\(searchResults\.companies\)/);
});
