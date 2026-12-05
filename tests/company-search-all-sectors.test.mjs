import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const edge = readFileSync(
  new URL("../supabase/functions/app-services/index.ts", import.meta.url),
  "utf8"
);

test("all-sectors search accepts the empty selection and its public label", () => {
  const start = edge.indexOf("function getSearchProfile(");
  const end = edge.indexOf("function isRelevantPlace(", start);
  assert.ok(start >= 0 && end > start, "search profile and relevance helpers must exist");

  const profile = edge.slice(start, end);
  assert.match(profile, /if \(!s \|\| \/\\b\(tous les secteurs\|all sectors\)\\b\//);
  assert.match(profile, /type: "all"/);
  assert.match(
    profile,
    /categories: "commercial,catering,accommodation,office,healthcare,education,service"/
  );
  assert.match(profile, /label: "Tous les secteurs"/);
  assert.match(profile, /requiredCategories: \[\]/);
  assert.match(profile, /keywords: \[\]/);
});

test("all-sectors results are retained when they have a place name", () => {
  const start = edge.indexOf("function isRelevantPlace(");
  const end = edge.indexOf("/* ============================================================\n   RECHERCHE ENTREPRISES", start);
  assert.ok(start >= 0 && end > start, "place relevance helper must exist");

  const relevance = edge.slice(start, end);
  assert.match(relevance, /if \(profile\.type === "all"\)\s*\{\s*return name\.length > 0;\s*\}/);
  assert.match(relevance, /const name = normalize\(properties\?\.name\)/);
});
