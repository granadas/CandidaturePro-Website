import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const migration = readFileSync(new URL("../supabase/migrations/20261129220000_align_premium_cv_template_policy_with_editor.sql", import.meta.url), "utf8");
const editorHtml = readFileSync(new URL("../app/index.html", import.meta.url), "utf8");
const appScript = readFileSync(new URL("../app/app.js", import.meta.url), "utf8");
const editorTemplates = [...editorHtml.matchAll(/<option value="([^"]+)">[^<]*· (?:inclus|Premium)<\/option>/g)].map(([, value]) => value);

test("saved CV variants allow every current editor template for active Premium", () => {
  assert.deepEqual(editorTemplates, ["classic", "elegance", "prestige", "signature"]);
  assert.match(migration, /ON public\.web_cv_variants AS RESTRICTIVE/);
  for (const template of editorTemplates.slice(1)) assert.ok(migration.includes("'" + template + "'"), "RLS policy missing editor template: " + template);
  assert.match(migration, /fields->>'template' = 'classic'/);
  assert.match(migration, /lower\(p\.plan\) = 'premium'/);
  assert.match(migration, /p\.premium_until IS NULL OR p\.premium_until > now\(\)/);
  assert.match(migration, /FOR INSERT TO authenticated/);
  assert.match(migration, /FOR UPDATE TO authenticated/);
  assert.match(migration, /user_id = \(SELECT auth\.uid\(\)\)/);
});

test("legacy Premium aliases load into the current editor models", () => {
  assert.ok(appScript.includes('cvForm.elements.template.value = "signature"'));
  assert.ok(appScript.includes('cvForm.elements.template.value = "elegance"'));
});

test("Free CV editing falls back to Classic", () => {
  assert.match(appScript, /function hasPremiumCv\(\)/);
  assert.match(appScript, /!hasPremiumCv\(\) && cvForm\.elements\.template\.value !== "classic"/);
});
