import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const app = readFileSync(new URL("../app/app.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../app/index.html", import.meta.url), "utf8");
const outlook = readFileSync(new URL("../supabase/functions/outlook-web/index.ts", import.meta.url), "utf8");

test("the reviewed application form lets the user choose Gmail or Outlook", () => {
  assert.match(html, /id="send-provider"/);
  assert.match(html, /<option value="gmail">Gmail<\/option>/);
  assert.match(html, /<option value="outlook">Outlook<\/option>/);
  assert.match(app, /function mailProviderFunction\(provider\).*outlook-web.*gmail-web/);
});

test("the final check requires the selected mail provider to be configured and connected", () => {
  assert.match(app, /async function checkSendDraft\(application, files, provider\)/);
  assert.match(app, /invokeEdgeFunction\(mailProviderFunction\(provider\), \{ action: "status" \}\)/);
  assert.match(app, /Connectez " \+ providerName \+ " dans Paramètres/);
});

test("individual and batch sending route through each reviewed provider", () => {
  assert.match(app, /provider: sendProvider\.value/);
  assert.match(app, /invokeEdgeFunction\(mailProviderFunction\(draft\.provider\), \{ action: "send"/);
  assert.match(app, /invokeEdgeFunction\(mailProviderFunction\(draft\.provider\), \{/);
  assert.match(app, /JSON\.stringify\(\{ subject: subject\.value, message: message\.value, provider: sendProvider\.value \}\)/);
});

test("the Outlook Edge Function supports authenticated mail sending with Mail.Send", () => {
  assert.match(outlook, /"Mail\.Send"/);
  assert.match(outlook, /body\?\.action === "send"/);
  assert.match(outlook, /"https:\/\/graph\.microsoft\.com\/v1\.0\/me\/messages/);
  assert.match(outlook, /provider: "outlook"/);
});


test("the web app cache-busts the Outlook sender code and describes it accurately", () => {
  assert.match(html, /app\.js\?v=20261207-company-search-freshness/);
  assert.match(html, /Au contrôle final, choisissez Gmail ou Outlook comme expéditeur/);
  assert.doesNotMatch(html, /Connecter Outlook ne le sélectionne pas comme expéditeur/);
});
