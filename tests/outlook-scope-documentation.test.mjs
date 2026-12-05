import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const implementation = readFileSync(new URL("../supabase/functions/outlook-web/index.ts", import.meta.url), "utf8");
const guide = readFileSync(new URL("../app/README.md", import.meta.url), "utf8");

test("Outlook documentation lists the delegated scopes required by the implementation", () => {
  for (const scope of ["Mail.Read", "Mail.ReadWrite", "Mail.Send", "offline_access"]) {
    assert.ok(implementation.includes('"' + scope + '"'), "OAuth implementation must require " + scope);
    assert.ok(guide.includes("`" + scope + "`"), "Outlook setup guide must document " + scope);
  }
});
