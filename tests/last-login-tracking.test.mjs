import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const app = readFileSync(new URL("../app/app.js", import.meta.url), "utf8");

test("web sign-in and restored sessions update last-login metadata", () => {
  const helperStart = app.indexOf("async function touchMyProfileLogin()");
  const helperEnd = app.indexOf("async function invokeEdgeFunction", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart, "last-login helper is present");
  const helper = app.slice(helperStart, helperEnd);
  assert.match(helper, /supabaseRpc\("touch_my_profile",\s*\{\s*p_app_version:/);
  assert.match(helper, /catch\s*\(error\)/, "tracking errors must not block sign-in");

  const loginStart = app.indexOf('loginForm.addEventListener("submit"');
  const loginCall = app.indexOf("await touchMyProfileLogin();", loginStart);
  const dashboard = app.indexOf('showView("dashboard");', loginStart);
  assert.ok(loginStart >= 0 && loginCall > loginStart && dashboard > loginCall,
    "password login records last-login metadata before opening the dashboard");

  const bootstrapStart = app.indexOf("async function bootstrap()");
  const bootstrapEnd = app.indexOf("\n  }", bootstrapStart);
  const bootstrap = app.slice(bootstrapStart, bootstrapEnd);
  assert.match(bootstrap, /await ensureSession\(\);[\s\S]*?await touchMyProfileLogin\(\);/,
    "restored OAuth and existing sessions update last-login metadata");
});
