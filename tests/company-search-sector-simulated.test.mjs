import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const edge = readFileSync(
  new URL("../supabase/functions/app-services/index.ts", import.meta.url),
  "utf8"
);

function executableSearchHelpers() {
  const normalizeStart = edge.indexOf("function normalize(");
  const profileStart = edge.indexOf("function getSearchProfile(", normalizeStart);
  const relevantStart = edge.indexOf("function isRelevantPlace(", profileStart);
  const relevantEnd = edge.indexOf(
    "/* ============================================================\n   RECHERCHE ENTREPRISES",
    relevantStart
  );
  assert.ok(normalizeStart >= 0 && profileStart > normalizeStart);
  assert.ok(relevantStart > profileStart && relevantEnd > relevantStart);

  const normalize = edge.slice(normalizeStart, profileStart);
  const profile = edge.slice(profileStart, relevantStart);
  const relevant = edge.slice(relevantStart, relevantEnd);

  return [normalize, profile, relevant].join("\n")
    .replace("function normalize(value: unknown): string", "function normalize(value)")
    .replace("function getSearchProfile(sectorRaw: string)", "function getSearchProfile(sectorRaw)")
    .replace(/properties: any/g, "properties")
    .replace(/profile: ReturnType<typeof getSearchProfile>/g, "profile")
    .replace(/\): boolean\s*\{/g, ") {")
    .replace(/const categories: string\[\]/g, "const categories")
    .replace(/x: unknown/g, "x");
}

function helpers() {
  const context = {};
  vm.runInNewContext(
    `${executableSearchHelpers()}; globalThis.testHelpers = { getSearchProfile, isRelevantPlace }`,
    context
  );
  return context.testHelpers;
}

test("all-sectors profile accepts a blank selection without narrow keyword restrictions", () => {
  const { getSearchProfile } = helpers();
  const profile = getSearchProfile("");
  assert.equal(profile.type, "all");
  assert.equal(profile.label, "Tous les secteurs");
  assert.deepEqual(Array.from(profile.requiredCategories), []);
  assert.deepEqual(Array.from(profile.keywords), []);
  assert.equal(profile.categories, "commercial,catering,accommodation,office,healthcare,education,service");
});

test("simulated sector results accept matching businesses and reject unrelated ones", () => {
  const { getSearchProfile, isRelevantPlace } = helpers();
  const scenarios = [
    {
      sector: "Crèche / Petite enfance",
      matching: { name: "Les Petits Pas", categories: ["childcare.kindergarten"] },
      unrelated: { name: "Garage du Centre", categories: ["service.vehicle.repair"] }
    },
    {
      sector: "Hôtellerie",
      matching: { name: "Hôtel du Lac", categories: ["accommodation.hotel"] },
      unrelated: { name: "Café du Lac", categories: ["catering.cafe"] }
    },
    {
      sector: "Automobile",
      matching: { name: "Garage du Centre", categories: ["service.vehicle.repair.car"] },
      unrelated: { name: "École du Centre", categories: ["education.school"] }
    },
    {
      sector: "Éducation / Formation",
      matching: { name: "École du Centre", categories: ["education.school"] },
      unrelated: { name: "Hôtel du Centre", categories: ["accommodation.hotel"] }
    },
    {
      sector: "Logistique / Transport",
      matching: { name: "Cargo Léman", categories: ["office.logistics"] },
      unrelated: { name: "Cabinet médical", categories: ["healthcare.clinic_or_praxis"] }
    }
  ];

  for (const scenario of scenarios) {
    const profile = getSearchProfile(scenario.sector);
    assert.equal(isRelevantPlace(scenario.matching, profile), true, scenario.sector + " should retain a matching fixture");
    assert.equal(isRelevantPlace(scenario.unrelated, profile), false, scenario.sector + " should reject an unrelated fixture");
  }
});

test("all-sectors simulated results keep named businesses from different categories", () => {
  const { getSearchProfile, isRelevantPlace } = helpers();
  const profile = getSearchProfile("Tous les secteurs");
  assert.equal(isRelevantPlace({ name: "Pharmacie Centrale", categories: ["healthcare.pharmacy"] }, profile), true);
  assert.equal(isRelevantPlace({ name: "École du Parc", categories: ["education.school"] }, profile), true);
  assert.equal(isRelevantPlace({ name: "", categories: ["commercial.supermarket"] }, profile), false);
});
