import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../supabase/functions/delete-my-account/index.ts", import.meta.url), "utf8");

function makeHandler({ userId = "fake-user-123" } = {}) {
  const calls = [];
  let handler;
  const executable = source
    .replace(/^import .*;\s*/m, "")
    .replace("(message: string, status: number)", "(message, status)")
    .replace("(request: Request)", "(request)")
    .replace("let body: { confirmation?: unknown } = {};", "let body = {};");
  const context = {
    Deno: {
      serve: (fn) => { handler = fn; },
      env: { get: (name) => ({
        SUPABASE_URL: "https://fake-project.invalid",
        SUPABASE_SERVICE_ROLE_KEY: "fake-service-role-key",
        SUPABASE_ANON_KEY: "fake-anon-key",
      })[name] },
    },
    fetch: async (url, options = {}) => {
      calls.push({ url: String(url), options });
      if (String(url).endsWith("/auth/v1/user")) {
        return new Response(JSON.stringify({ id: userId }), { status: 200 });
      }
      if (String(url).includes("/auth/v1/admin/users/")) return new Response(null, { status: 204 });
      throw new Error("Unexpected request URL");
    },
    Request,
    Response,
    console: { error() {} },
  };
  vm.runInNewContext(executable, context, { timeout: 1000 });
  return { handler, calls };
}

test("account deletion rejects missing authentication and missing confirmation without calling Auth", async () => {
  const { handler, calls } = makeHandler();
  const unauthenticated = await handler(new Request("https://fake.invalid/delete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirmation: "SUPPRIMER" }),
  }));
  assert.equal(unauthenticated.status, 401);
  assert.equal(calls.length, 0);

  const unconfirmed = await handler(new Request("https://fake.invalid/delete", {
    method: "POST",
    headers: { authorization: "Bearer fake-session", "content-type": "application/json" },
    body: JSON.stringify({ confirmation: "no" }),
  }));
  assert.equal(unconfirmed.status, 400);
  assert.equal(calls.length, 0);
});

test("account deletion can target only the authenticated fake user", async () => {
  const { handler, calls } = makeHandler({ userId: "fake-authenticated-user" });
  const response = await handler(new Request("https://fake.invalid/delete", {
    method: "POST",
    headers: { authorization: "Bearer fake-session", "content-type": "application/json" },
    body: JSON.stringify({ confirmation: "SUPPRIMER", userId: "fake-attacker-selected-user" }),
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { deleted: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "https://fake-project.invalid/auth/v1/user");
  assert.equal(calls[1].url, "https://fake-project.invalid/auth/v1/admin/users/fake-authenticated-user");
  assert.equal(calls[1].options.method, "DELETE");
  assert.equal(calls[1].options.headers.Authorization, "Bearer fake-service-role-key");
});
