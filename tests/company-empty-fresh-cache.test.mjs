import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../app/app.js", import.meta.url), "utf8");
test("stored valid companies are reused without expiry through the quota-checked server action", () => {
  const start = source.indexOf("async function searchCompanies({ complete = false } = {})");
  const end = source.indexOf("function renderJobs()", start);
  assert.ok(start >= 0 && end > start);
  const body = source.slice(start, end);
  assert.match(body, /action: "company_search"/);
  assert.match(body, /payload: \{ sector, city, radius, complete \}/);
  assert.match(body, /result\.source === "cache"/);
  assert.doesNotMatch(body, /supabaseRpc\("get_(?:cached|geocoded|reusable)_company_search"/);
});
