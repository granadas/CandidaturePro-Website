import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const migration = readFileSync(new URL("../supabase/migrations/20261129220000_align_premium_cv_template_policy_with_editor.sql", import.meta.url), "utf8");

test("saved CV variants allow each current Premium template only with active Premium", () => {
  assert.match(migration, /ON public\.web_cv_variants AS RESTRICTIVE/);
  for (const template of ["elegance", "prestige", "signature"]) {
    assert.ok(migration.includes("'" + template + "'"), "Missing Premium template: " + template);
  }
  assert.match(migration, /fields->>'template' = 'classic'/);
  assert.match(migration, /lower\(p\.plan\) = 'premium'/);
  assert.match(migration, /p\.premium_until IS NULL OR p\.premium_until > now\(\)/);
  assert.match(migration, /FOR INSERT TO authenticated/);
  assert.match(migration, /FOR UPDATE TO authenticated/);
  assert.match(migration, /user_id = \(SELECT auth\.uid\(\)\)/);
});

test("legacy premium template aliases stay gated by the Premium policy", () => {
  assert.match(migration, /'modern', 'compact'/);
});
