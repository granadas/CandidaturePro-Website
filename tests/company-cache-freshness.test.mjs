import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../app/app.js", import.meta.url), "utf8");
const start = source.indexOf("function normalizeCompany(");
const end = source.indexOf("function isSearchableCompany(", start);
assert.ok(start >= 0 && end > start, "company freshness helpers must exist");
const helpers = source.slice(start, end);

class FixedDate extends Date {
  static now() { return Date.parse("2026-12-07T12:00:00.000Z"); }
}

const { normalizeCompany, companyFreshnessLabel, companySearchFallbackNotice } =
  vm.runInNewContext(helpers + "; ({ normalizeCompany, companyFreshnessLabel, companySearchFallbackNotice })", {
    Date: FixedDate
  });

test("local company results expose freshness from the shared cache timestamp", () => {
  const recent = normalizeCompany({
    company_name: "Example SA",
    refreshed_at: "2026-12-06T12:00:00.000Z",
    is_fresh: true
  });
  assert.equal(recent.refreshedAt, "2026-12-06T12:00:00.000Z");
  assert.match(companyFreshnessLabel(recent), /Donnée récente/);
  assert.match(companyFreshnessLabel(recent), /il y a 1 j/);

  const stale = normalizeCompany({
    company_name: "Example SA",
    refreshed_at: "2026-11-01T12:00:00.000Z",
    is_fresh: false
  });
  assert.match(companyFreshnessLabel(stale), /À actualiser/);
});

test("unknown cache age is disclosed and live results are labeled separately", () => {
  assert.equal(companyFreshnessLabel(normalizeCompany({ company_name: "Unknown" })), "Fraîcheur inconnue");
  assert.match(companyFreshnessLabel({ freshnessSource: "live" }), /Source externe/);
});

test("company search asset cache key advances with the freshness behavior", () => {
  const html = readFileSync(new URL("../app/index.html", import.meta.url), "utf8");
  assert.match(html, /app\\.js\\?v=20261207-company-search-freshness/);
});

test("company search displays required Geoapify and OpenStreetMap attribution", () => {
  const html = readFileSync(new URL("../app/index.html", import.meta.url), "utf8");
  assert.match(html, /href="https:\/\/www\.geoapify\.com\/"[^>]*>Powered by Geoapify<\/a>/);
  assert.match(html, /href="https:\/\/www\.openstreetmap\.org\/copyright"[^>]*>© OpenStreetMap contributors<\/a>/);
});

test("a full external-credit budget retains local results and explains the fallback", () => {
  const limited = "Le plafond mensuel global de 100 crédits API est atteint.";
  assert.match(companySearchFallbackNotice(limited, 4), /résultats de la base restent affichés/);
  assert.match(companySearchFallbackNotice(limited, 0), /aucun résultat local/);
  assert.equal(companySearchFallbackNotice("Service indisponible.", 2), "Service indisponible.");
});
