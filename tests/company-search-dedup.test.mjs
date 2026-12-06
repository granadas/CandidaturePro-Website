import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const js = readFileSync(new URL("../app/app.js", import.meta.url), "utf8");

test("company search deduplicates results without merging distinct branches", () => {
  const searchableStart = js.indexOf("function isSearchableCompany(");
  const uniqueStart = js.indexOf("function uniqueSearchableCompanies(", searchableStart);
  const uniqueEnd = js.indexOf("function isSuspectCompanyWebsite(", uniqueStart);
  const renderStart = js.indexOf("function renderCompanies(", uniqueEnd);
  assert.ok(searchableStart >= 0 && uniqueStart > searchableStart && uniqueEnd > uniqueStart);
  assert.ok(renderStart > uniqueEnd);

  const implementation = js.slice(searchableStart, uniqueEnd);
  assert.match(implementation, /normalize\("NFKC"\)/);
  assert.match(implementation, /canonical\(company\.address\)/);
  assert.match(implementation, /canonical\(company\.city\)/);
  assert.match(implementation, /name \+ "\\|city\\|" \+ city \+ "\\|address\\|" \+ address/);
  assert.match(implementation, /canonical\(company\.id\)/);
  assert.match(implementation, /if \(!key\) return true/);
  assert.doesNotMatch(implementation, /canonical\(company\.address \|\| company\.city\)/);
  assert.match(implementation, /seen\.has\(key\)/);

  const fixtures = [
    { id: "geneva-main", name: "Employer", city: "Genève", address: "Rue du Lac 1" },
    { id: "geneva-duplicate", name: "Employer", city: "Genève", address: "Rue du Lac 1" },
    { id: "geneva-branch", name: "Employer", city: "Genève", address: "Rue du Rhône 2" },
    { id: "lausanne-branch", name: "Employer", city: "Lausanne", address: "Rue du Lac 1" },
    { id: "no-address-a", name: "Employer", city: "Genève", address: "" },
    { id: "no-address-b", name: "Employer", city: "Genève", address: "" }
  ];
  const context = { fixtures };
  const result = vm.runInNewContext(
    `${implementation}; uniqueSearchableCompanies(fixtures).map(company => company.id)`,
    context
  );
  assert.deepEqual(Array.from(result), [
    "geneva-main",
    "geneva-branch",
    "lausanne-branch",
    "no-address-a",
    "no-address-b"
  ]);
});

test("street-only results and non-automotive fuel stations are excluded", () => {
  const start = js.indexOf("function isSearchableCompany(");
  const end = js.indexOf("function uniqueSearchableCompanies(", start);
  assert.ok(start >= 0 && end > start);
  const predicate = js.slice(start, end);
  const result = vm.runInNewContext(
    `${predicate}; [
      isSearchableCompany({ name: "Avenue de Genève", sector: "Tous les secteurs" }),
      isSearchableCompany({ name: "AVIA", sector: "Automobile" }),
      isSearchableCompany({ name: "Garage du Centre", sector: "Automobile" })
    ]`
  );
  assert.deepEqual(Array.from(result), [false, false, true]);
});

test("search results still pass through deduplication for cache and live provider results", () => {
  assert.match(js, /companyResults = usableCachedCompanies/);
  assert.match(js, /const usableCachedCompanies = uniqueSearchableCompanies\(cachedCompanies\)/);
  assert.match(js, /companyResults = uniqueSearchableCompanies\(displayCompanies\.map\(normalizeCompany\)\)/);
});
