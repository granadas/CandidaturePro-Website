import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { chromium } from "playwright";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webp": "image/webp"
};

let server;
let browser;
let baseUrl;

before(async () => {
  server = createServer(async (request, response) => {
    try {
      const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
      let filePath = resolve(projectRoot, "." + pathname);
      if (filePath !== projectRoot && !filePath.startsWith(projectRoot + sep)) {
        response.writeHead(403);
        response.end("Forbidden");
        return;
      }
      let fileInfo = await stat(filePath);
      if (fileInfo.isDirectory()) filePath = resolve(filePath, "index.html");
      const content = await readFile(filePath);
      response.writeHead(200, {
        "Content-Type": mimeTypes[extname(filePath)] || "application/octet-stream",
        "Cache-Control": "no-store"
      });
      response.end(content);
    } catch {
      response.writeHead(404);
      response.end("Not found");
    }
  });
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  baseUrl = "http://127.0.0.1:" + server.address().port;
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  if (browser) await browser.close();
  if (server) await new Promise(resolveClose => server.close(resolveClose));
});

async function openFixture(plan, viewport = { width: 390, height: 844 }, options = {}) {
  const page = await browser.newPage({ viewport });
  const writes = [];
  const externalSupabaseRequests = [];
  const providerRequests = [];
  const activeSessionRequests = [];
  const activeSessionLedger = options.activeSessionLedger || new Map();
  let failNextActiveSessionCheck = false;
  const followupAttempts = new Map();
  const followupApp = {
    id: "fake-followup-application-0001",
    user_id: "00000000-0000-4000-8000-000000000001",
    company_name: "Employeur fictif",
    company_city: "Genève",
    company_email: "rh@example.invalid",
    job_title: "Assistante administrative",
    status: "sent",
    sent_at: new Date(Date.now() - 40 * 86400000).toISOString(),
    next_follow_up_at: new Date(Date.now() - 86400000).toISOString(),
    last_inbound_at: null,
    last_automatic_reply_at: null,
    last_human_reply_at: null,
    last_reply_read_at: null,
    last_follow_up_sent_at: null,
    follow_up_delay_days: 10,
    hidden_at: null,
    notes: null,
    updated_at: "2026-01-01T12:00:00.000Z",
    last_activity_at: new Date(Date.now() - 40 * 86400000).toISOString()
  };
  let failNextFollowupResponse = false;
  let followupScenario = false;

  page.on("request", request => {
    if (new URL(request.url()).hostname.endsWith(".supabase.co")) {
      externalSupabaseRequests.push(request.url());
    }
  });

  await page.route("**/app/config.js", route => route.fulfill({
    status: 200,
    contentType: "text/javascript; charset=utf-8",
    body: "window.CANDIDATURE_PRO_CONFIG = Object.freeze({ supabaseUrl: location.origin + '/mock-supabase', supabasePublishableKey: 'fixture-only', singleDeviceSessionsEnabled: " + (options.enableSingleDeviceSessions === true) + " });"
  }));

  await page.route("**/mock-supabase/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    const endpoint = url.pathname.replace("/mock-supabase", "");
    const method = request.method();
    let payload = [];
    let status = 200;

    if (endpoint.startsWith("/auth/v1/token")) {
      payload = { access_token: "fixture-access-token", refresh_token: "fixture-refresh-token",
        expires_in: 3600, user: { id: options.userId || "00000000-0000-4000-8000-000000000001", email: "fixture@example.invalid" } };
    } else if (endpoint === "/rest/v1/profiles") {
      payload = [{
        id: options.userId || "00000000-0000-4000-8000-000000000001",
        candidate_first_name: "Camille",
        candidate_last_name: "Exemple",
        candidate_email: "fixture@example.invalid",
        plan,
        premium_until: plan === "premium" ? "2028-01-01T00:00:00.000Z" : null,
        is_admin: false
      }];
    } else if (endpoint.endsWith("/rest/v1/rpc/get_reusable_company_search")) {
      payload = [{ company_name: "Entreprise fictive", city: "Genève", sector: "Tous les secteurs" }];
    } else if (endpoint.endsWith("/rest/v1/rpc/get_my_candidature_quota")) {
      payload = plan === "premium"
        ? { premium: true, used: 0, limit: 0 }
        : { premium: false, used: 3, limit: 3 };
    } else if (endpoint.endsWith("/rest/v1/rpc/get_my_web_tracking_counts")) {
      payload = followupScenario
        ? { replies: followupApp.last_human_reply_at ? 1 : 0,
            followups: followupApp.next_follow_up_at ? 1 : 0, interviews: 1 }
        : { replies: 2, followups: 1, interviews: 1 };
    } else if (endpoint.endsWith("/rest/v1/user_applications") && method === "GET" &&
               url.searchParams.get("select")?.includes("next_follow_up_at")) {
      payload = followupApp.hidden_at && url.searchParams.has("hidden_at") ? [] : [{ ...followupApp }];
    } else if (endpoint.endsWith("/rest/v1/user_applications") && method === "PATCH" &&
               url.searchParams.has("id")) {
      const patch = request.postDataJSON();
      Object.assign(followupApp, patch, { updated_at: new Date().toISOString() });
      payload = [{ id: followupApp.id }];
    } else if (endpoint.endsWith("/rest/v1/user_applications") && method === "GET" && options.includeApplication) {
      payload = [{
        id: "fake-application-0001",
        user_id: "00000000-0000-4000-8000-000000000001",
        company_name: "Employeur fictif",
        company_city: "Genève",
        company_email: "rh@example.invalid",
        job_title: "Assistante administrative",
        status: "ready",
        sent_at: null,
        updated_at: "2026-01-01T12:00:00.000Z"
      }];
    } else if (endpoint.endsWith("/rest/v1/rpc/is_company_email_blocked")) {
      payload = false;
    } else if (endpoint.endsWith("/rest/v1/user_applications") && method === "POST") {
      writes.push(request.postDataJSON());
      payload = [];
    } else if (endpoint === "/functions/v1/gmail-web" || endpoint === "/functions/v1/outlook-web") {
      const body = request.postDataJSON();
      providerRequests.push({ provider: endpoint.endsWith("gmail-web") ? "gmail" : "outlook", body });
      if (body.action === "status") payload = { configured: true, connected: true };
      else if (body.action === "send_followup") {
        const prior = followupAttempts.get(body.requestId);
        if (prior) {
          payload = { sent: true, tracked: true, duplicate: true };
        } else {
          followupAttempts.set(body.requestId, body.applicationId);
          followupApp.last_follow_up_sent_at = new Date().toISOString();
          followupApp.last_activity_at = followupApp.last_follow_up_sent_at;
          followupApp.next_follow_up_at = new Date(Date.now() + followupApp.follow_up_delay_days * 86400000).toISOString();
          payload = { sent: true, tracked: true };
          if (failNextFollowupResponse) {
            failNextFollowupResponse = false;
            await route.abort("connectionreset");
            return;
          }
        }
      } else payload = { sent: true, message_id: "fake-provider-message-id" };
    } else if (endpoint === "/functions/v1/stripe-live-billing" ||
               endpoint === "/functions/v1/stripe-sandbox-billing") {
      payload = { available: false, mode: "unavailable" };
    } else if (endpoint.endsWith("/functions/v1/app-services")) {
      const body = request.postDataJSON();
      if (body.action.startsWith("active_session_")) {
        const userId = options.userId || "00000000-0000-4000-8000-000000000001";
        const token = body.payload?.sessionToken;
        activeSessionRequests.push({ action: body.action, userId, token });
        if (body.action === "active_session_check" && failNextActiveSessionCheck) {
          failNextActiveSessionCheck = false;
          await route.abort("connectionreset");
          return;
        }
        if (body.action === "active_session_claim") {
          const previous = activeSessionLedger.get(userId);
          activeSessionLedger.set(userId, token);
          payload = { enabled: true, active: true, replaced: Boolean(previous && previous !== token) };
        } else if (body.action === "active_session_check") {
          payload = { enabled: true, active: activeSessionLedger.get(userId) === token };
        } else {
          const closed = activeSessionLedger.get(userId) === token;
          if (closed) activeSessionLedger.delete(userId);
          payload = { enabled: true, closed };
        }
      } else if (body.action === "company_search" && body.payload?.complete !== true) {
        payload = {
          source: "cache",
          quota: { premium: false, used: 1, limit: 3 },
          companies: [{ company_name: "Entreprise fictive", city: "Genève", sector: "Tous les secteurs", company_status: "active" }]
        };
      } else {
        status = 403;
        payload = { message: "Quota Free simulé atteint (3/3)." };
      }
    }

    await route.fulfill({
      status,
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify(payload)
    });
  });

  const fakeSession = {
    access_token: "fixture-access-token",
    refresh_token: "fixture-refresh-token",
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user: {
      id: options.userId || "00000000-0000-4000-8000-000000000001",
      email: "fixture@example.invalid"
    }
  };
  await page.addInitScript(session => {
    localStorage.setItem("candidature-pro-web-session", JSON.stringify(session));
  }, fakeSession);

  await page.goto(baseUrl + "/app/");
  await page.waitForFunction(expectedPlan =>
    document.querySelector("#current-plan")?.textContent ===
      (expectedPlan === "premium" ? "Premium" : "Free"), plan);
  return { page, writes, externalSupabaseRequests, providerRequests, followupApp, followupAttempts,
    enableFollowupScenario: () => { followupScenario = true; },
    activeSessionLedger, activeSessionRequests,
    failNextActiveSessionCheck: () => { failNextActiveSessionCheck = true; },
    failNextFollowup: () => { failNextFollowupResponse = true; } };
}

async function assertNoHorizontalOverflow(page, label) {
  const dimensions = await page.evaluate(() => ({
    viewport: window.innerWidth,
    client: document.documentElement.clientWidth,
    scroll: document.documentElement.scrollWidth,
    offenders: Array.from(document.body.querySelectorAll("*")).map(element => {
      const rect = element.getBoundingClientRect();
      return {
        tag: element.tagName.toLowerCase(),
        id: element.id,
        className: typeof element.className === "string" ? element.className.slice(0, 100) : "",
        left: Math.round(rect.left),
        right: Math.round(rect.right),
        width: Math.round(rect.width),
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth
      };
    }).filter(element => element.right > window.innerWidth + 1 || element.left < -1 ||
      element.scrollWidth > element.clientWidth + 1).slice(0, 12)
  }));
  assert.ok(
    dimensions.scroll <= dimensions.client + 1,
    label + " déborde horizontalement: scrollWidth=" + dimensions.scroll +
      ", clientWidth=" + dimensions.client + ", viewport=" + dimensions.viewport +
      ", éléments=" + JSON.stringify(dimensions.offenders)
  );
}

const viewports = [
  ["téléphone", { width: 390, height: 844 }],
  ["tablette", { width: 768, height: 1024 }],
  ["ordinateur", { width: 1365, height: 900 }]
];

for (const [device, viewport] of viewports) {
  for (const [label, pathname] of [
    ["site public", "/"],
    ["espace candidat", "/app/"],
    ["galerie des CV", "/app/cv-modeles.html"]
  ]) {
    test("mise en page sans débordement — " + label + ", " + device, async () => {
      const page = await browser.newPage({ viewport });
      await page.goto(baseUrl + pathname);
      await page.locator("body").waitFor({ state: "visible" });
      await assertNoHorizontalOverflow(page, label + " (" + device + ")");
      assert.ok(await page.locator("button:visible").count() > 0, label + " doit garder ses boutons accessibles");
      await page.close();
    });
  }

  test("navigation authentifiée et débordement des vues — " + device, async () => {
    const { page } = await openFixture("free", viewport);
    const menu = page.locator("#menu-toggle");
    const views = [
      ["dashboard", "dashboard"],
      ["companies", "companies-view"],
      ["jobs", "jobs-view"],
      ["applications", "applications-view"],
      ["tracking", "tracking-view"],
      ["profile", "profile-view"],
      ["documents", "documents-view"],
      ["premium", "premium-view"],
      ["support", "support-view"],
      ["settings", "settings-view"]
    ];

    for (const [name, id] of views) {
      if (await menu.isVisible() && await menu.getAttribute("aria-expanded") !== "true") {
        await menu.click();
      }
      await page.locator('.sidebar .nav-item[data-view="' + name + '"]').click();
      await page.waitForFunction(viewId =>
        document.getElementById(viewId)?.classList.contains("active"), id);
      await assertNoHorizontalOverflow(page, name + " (" + device + ")");
    }

    if (await page.locator("#current-plan").textContent() !== "Free") {
      throw new Error("Le compte fictif Free n'a pas conservé sa formule.");
    }
    await page.close();
  });
}

test("parcours Free simulé: quota, notifications, clavier, formulaire et brouillon local", async () => {
  const { page, writes, externalSupabaseRequests } = await openFixture("free");
  assert.match(await page.locator("#monthly-quota-detail").textContent(), /0 envoi\(s\) restant\(s\) sur 3 ce mois/);
  await page.waitForFunction(() => document.querySelector("#tracking-unread-badge")?.textContent === "2");

  const menu = page.locator("#menu-toggle");
  await menu.click();
  assert.equal(await menu.getAttribute("aria-expanded"), "true");
  await page.keyboard.press("Escape");
  assert.equal(await menu.getAttribute("aria-expanded"), "false");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "menu-toggle");

  await menu.click();
  await page.locator('.sidebar .nav-item[data-view="companies"]').click();
  await page.waitForFunction(() => document.querySelector("#companies-view")?.classList.contains("active"));
  assert.match(await page.locator(".search-foot").textContent(), /Free : 3 recherches\/mois au total/);
  await page.locator("#company-search-submit").click();
  const completeSearch = page.locator("#company-search-message").getByRole("button", { name: /Compléter par Internet/ });
  await completeSearch.waitFor();
  await completeSearch.click();
  await page.locator("#company-search-message").getByText("Quota Free simulé atteint (3/3).").waitFor();

  await menu.click();
  await page.locator('.sidebar .nav-item[data-view="documents"]').click();
  await page.waitForFunction(() => document.querySelector("#documents-view")?.classList.contains("active"));
  const premiumTemplate = page.locator('#cv-template-select option[value="elegance"]');
  assert.equal(await premiumTemplate.isDisabled(), true);
  assert.match(await page.locator("#cv-premium-access-status").textContent(), /seul le modèle Classique/);
  assert.match(await page.locator(".cv-wizard-progress").textContent(), /Étape 1 sur 4/);
  assert.match(await page.locator(".cv-wizard-progress-fill").getAttribute("style"), /width:\s*25%/);

  const previewToggle = page.locator(".cv-mobile-preview-toggle");
  await previewToggle.click();
  assert.equal(await previewToggle.getAttribute("aria-expanded"), "true");
  await page.keyboard.press("Escape");
  assert.equal(await previewToggle.getAttribute("aria-expanded"), "false");

  await menu.click();
  await page.locator('.sidebar .nav-item[data-view="applications"]').click();
  await page.waitForFunction(() => document.querySelector("#applications-view")?.classList.contains("active"));
  const company = page.locator("#application-company");
  assert.equal(await company.evaluate(element => element.checkValidity()), false);
  await page.locator("#application-draft-opt-in").check();
  await company.fill("Entreprise fictive de test");
  await page.locator("#application-job").fill("Assistante de bureau");
  await page.locator("#application-city").fill("Genève");
  assert.equal(await company.evaluate(element => element.checkValidity()), true);
  assert.ok(await page.evaluate(() => localStorage.getItem("cp-application-form-draft-v1")));
  await page.locator("#application-clear-local-draft").click();
  assert.equal(await page.evaluate(() => localStorage.getItem("cp-application-form-draft-v1")), null);
  await page.locator("#application-submit").click();
  await page.locator("#application-message").getByText("Candidature ajoutée.").waitFor();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].company_name, "Entreprise fictive de test");
  assert.deepEqual(externalSupabaseRequests, [], "aucune requête ne doit atteindre le vrai projet Supabase");
  await page.close();
});

test("parcours de relance simulé: programmation, notification, confirmation, suivi et anti-doublon réseau", async () => {
  const { page, externalSupabaseRequests, providerRequests, followupApp, followupAttempts, enableFollowupScenario, failNextFollowup } = await openFixture("free");
  enableFollowupScenario();
  const menu = page.locator("#menu-toggle");
  if (await menu.isVisible()) await menu.click();
  await page.locator('.sidebar .nav-item[data-view="tracking"]').click();
  await page.waitForFunction(() => document.querySelector("#tracking-view")?.classList.contains("active"));
  await page.locator('#tracking-list [data-followup-choice][value="fake-followup-application-0001"]').waitFor();

  assert.equal(await page.locator("#tracking-due-count").textContent(), "1", "le rappel échu doit apparaître dans les notifications de suivi");
  assert.equal(await page.locator("#stat-followups").textContent(), "1", "le tableau de bord doit compter la relance programmée");
  await page.locator('#tracking-list [data-followup-choice][value="fake-followup-application-0001"]').check();
  await page.locator("#followup-batch").click();
  const dialog = page.locator("#followup-dialog");
  await dialog.locator("textarea").first().fill("Bonjour, ceci est une relance fictive de test.");
  failNextFollowup();
  await dialog.locator("#followup-form").evaluate(form => form.requestSubmit());
  await page.locator("#followup-status").getByText(/incertain|erreur|réseau|fetch/i).waitFor({ timeout: 5000 }).catch(() => {});

  // La première requête a atteint le faux fournisseur, mais sa réponse est perdue.
  // Le brouillon garde le même UUID et une nouvelle tentative ne peut créer un second envoi.
  assert.equal(followupAttempts.size, 1);
  assert.ok(followupApp.last_follow_up_sent_at);
  const firstRequest = providerRequests.filter(item => item.body.action === "send_followup");
  assert.equal(firstRequest.length, 1);
  const stored = await page.evaluate(() => Object.entries(sessionStorage).find(([key]) => key.startsWith("candidature-pro-followup:"))?.[1]);
  assert.ok(stored, "l’identifiant de la tentative incertaine doit rester mémorisé");
  assert.equal(JSON.parse(stored).requestId, firstRequest[0].body.requestId);

  await page.reload();
  await page.waitForFunction(() => document.querySelector("#current-plan")?.textContent === "Free");
  if (await menu.isVisible()) await menu.click();
  await page.locator('.sidebar .nav-item[data-view="tracking"]').click();
  await page.waitForFunction(() => document.querySelector("#tracking-view")?.classList.contains("active"));
  await page.locator('#tracking-list [data-followup-choice][value="fake-followup-application-0001"]').waitFor();
  await page.locator('#tracking-filter').selectOption("uncertain");
  await page.locator('#tracking-list [data-followup-choice][value="fake-followup-application-0001"]').check();
  await page.locator("#followup-batch").click();
  const retryDialog = page.locator("#followup-dialog");
  assert.equal(await retryDialog.locator("textarea").first().inputValue(), "Bonjour, ceci est une relance fictive de test.");
  assert.equal(await retryDialog.locator("#followup-confirm").isDisabled(), false);
  await retryDialog.locator("#followup-form").evaluate(form => form.requestSubmit());
  await page.locator("#followup-status").getByText(/relance envoyée/i).waitFor();
  assert.equal(followupAttempts.size, 1, "la reprise doit réutiliser l’UUID et ne pas doubler l’envoi");
  assert.equal(providerRequests.filter(item => item.body.action === "send_followup").length, 2);
  assert.equal(providerRequests[0].body.requestId, providerRequests[1].body.requestId);
  assert.equal(await page.evaluate(() => Object.keys(sessionStorage).some(key => key.startsWith("candidature-pro-followup:"))), false,
    "après confirmation, le brouillon anti-doublon est supprimé");
  assert.ok(followupApp.last_follow_up_sent_at);
  assert.ok(Date.parse(followupApp.next_follow_up_at) > Date.now(), "la confirmation reporte la prochaine échéance");
  assert.deepEqual(externalSupabaseRequests, [], "le parcours ne contacte jamais Supabase réel");
  await page.close();
});

test("session appareil simulée: remplacement, reconnexion, fermeture conditionnelle et panne réseau", async () => {
  const userId = "00000000-0000-4000-8000-000000000007";
  const first = await openFixture("free", undefined, { enableSingleDeviceSessions: true, userId });
  await first.page.waitForFunction(() => document.querySelector("#current-plan")?.textContent === "Free");
  await first.page.waitForFunction(() => document.querySelector("#active-session-status")?.hidden === true);
  assert.equal(first.activeSessionLedger.size, 1);
  const tokenA = first.activeSessionLedger.get(userId);
  assert.ok(first.activeSessionRequests.some(item => item.action === "active_session_claim" && item.token === tokenA));

  const second = await openFixture("free", undefined, {
    enableSingleDeviceSessions: true, userId, activeSessionLedger: first.activeSessionLedger
  });
  await second.page.waitForFunction(() => document.querySelector("#current-plan")?.textContent === "Free");
  await second.page.waitForFunction(() => document.querySelector("#active-session-status")?.hidden === true);
  const tokenB = second.activeSessionLedger.get(userId);
  assert.notEqual(tokenA, tokenB, "chaque navigateur fictif reçoit un identifiant distinct");
  assert.ok(second.activeSessionRequests.some(item => item.action === "active_session_claim" && item.token === tokenB));

  await first.page.locator('[data-view-link="companies"]').first().click();
  await first.page.locator("#company-search-form").evaluate(form => form.requestSubmit());
  await first.page.locator("#company-search-message").getByText(/remplacée sur un autre appareil/i).waitFor();
  assert.equal(await first.page.evaluate(() => JSON.parse(localStorage.getItem("candidature-pro-web-session"))?.user?.id), userId,
    "le remplacement ne révoque ni n’efface la session Auth existante");
  assert.equal(await second.page.locator("#active-session-status").isHidden(), true);

  // Une panne de vérification conserve l’authentification et bloque l’opération protégée sans déconnexion.
  second.failNextActiveSessionCheck();
  await second.page.locator('[data-view-link="companies"]').first().click();
  await second.page.locator("#company-search-form").evaluate(form => form.requestSubmit());
  await second.page.locator("#company-search-message").getByText(/réseau revient/i).waitFor();
  assert.equal(await second.page.evaluate(() => JSON.parse(localStorage.getItem("candidature-pro-web-session"))?.user?.id), userId);
  assert.equal(second.activeSessionLedger.get(userId), tokenB);

  // Signing out the replaced A cannot close the newer B reservation.
  if (await first.page.locator("#menu-toggle").isVisible()) await first.page.locator("#menu-toggle").click();
  await first.page.locator("#sign-out").click();
  await first.page.waitForURL(baseUrl + "/");
  assert.equal(first.activeSessionLedger.get(userId), tokenB,
    "la fermeture retardée de A ne peut pas effacer la réservation plus récente de B");
  assert.ok(first.activeSessionRequests.some(item => item.action === "active_session_close" && item.token === tokenA));
  if (await second.page.locator("#menu-toggle").isVisible()) await second.page.locator("#menu-toggle").click();
  await second.page.locator("#sign-out").click();
  await second.page.waitForURL(baseUrl + "/");
  assert.equal(second.activeSessionLedger.has(userId), false, "la déconnexion ferme la réservation active");
  assert.ok(second.activeSessionRequests.some(item => item.action === "active_session_close" && item.token === tokenB));
  assert.deepEqual(first.externalSupabaseRequests, []);
  assert.deepEqual(second.externalSupabaseRequests, []);
  await first.page.close();
  await second.page.close();
});

test("parcours Premium simulé: modèles, jauge du CV et accès Premium", async () => {
  const { page, externalSupabaseRequests } = await openFixture("premium");
  assert.equal(await page.locator("#current-plan").textContent(), "Premium");
  assert.match(await page.locator("#monthly-quota-detail").textContent(), /Envois illimités/);
  const menu = page.locator("#menu-toggle");
  if (await menu.isVisible()) await menu.click();
  await page.locator('.sidebar .nav-item[data-view="documents"]').click();
  await page.waitForFunction(() => document.querySelector("#documents-view")?.classList.contains("active"));
  assert.equal(await page.locator('#cv-template-select option[value="signature"]').isDisabled(), false);
  assert.equal(await page.locator("#cv-targeting").isHidden(), false);
  await page.locator("#cv-template-select").selectOption("signature");
  assert.equal(await page.locator("#cv-live-style").textContent(), "Signature");
  await page.locator('.cv-step-controls:not([hidden]) button').getByText("Continuer : Identité").click();
  assert.match(await page.locator(".cv-wizard-progress").textContent(), /Étape 2 sur 4/);
  assert.match(await page.locator(".cv-wizard-progress-fill").getAttribute("style"), /width:\s*50%/);
  await page.keyboard.press("End");
  assert.deepEqual(externalSupabaseRequests, [], "les appels Premium doivent rester sur les API simulées");
  await page.close();
});


for (const provider of ["gmail", "outlook"]) {
  test("simulation d’envoi " + provider + " avec faux endpoints uniquement", async () => {
    const { page, providerRequests, externalSupabaseRequests } = await openFixture("premium", undefined, {
      includeApplication: true
    });
    await page.route("https://gmail.googleapis.com/**", route => route.abort());
    await page.route("https://graph.microsoft.com/**", route => route.abort());

    const menu = page.locator("#menu-toggle");
    if (await menu.isVisible()) await menu.click();
    await page.locator('.sidebar .nav-item[data-view="applications"]').click();
    await page.waitForFunction(() => document.querySelector("#applications-view")?.classList.contains("active"));
    await page.locator('[data-action="send"]').click();
    await page.locator("#send-provider").selectOption(provider);
    await page.locator("#send-subject").fill("Candidature fictive de test");
    await page.locator("#send-message").fill("Message simulé. Aucun e-mail ne sera envoyé.");
    await page.locator("#send-submit").click();
    await page.locator("#send-review").waitFor({ state: "visible" });
    assert.ok(providerRequests.some(request => request.provider === provider && request.body.action === "status"));
    assert.equal(providerRequests.some(request => request.body.action === "send"), false,
      "aucun envoi simulé avant confirmation");

    await page.locator("#send-submit").click();
    await page.waitForFunction(providerName => document.querySelector("#applications-message")?.textContent.includes("Candidature envoyée via " + providerName + "."), provider === "gmail" ? "Gmail" : "Outlook");
    const sends = providerRequests.filter(request => request.body.action === "send");
    assert.equal(sends.length, 1);
    assert.equal(sends[0].provider, provider);
    assert.equal(sends[0].body.recipient, "rh@example.invalid");
    assert.equal(sends[0].body.subject, "Candidature fictive de test");
    assert.equal(sends[0].body.message, "Message simulé. Aucun e-mail ne sera envoyé.");
    assert.deepEqual(externalSupabaseRequests, [], "aucune requête ne doit atteindre le vrai projet Supabase");
    await page.close();
  });
}

test("galerie de modèles: navigation au clavier et pagination des aperçus", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(baseUrl + "/app/cv-modeles.html");
  await page.locator(".demo-open").first().click();
  const dialog = page.locator("#demo-detail");
  assert.equal(await dialog.evaluate(element => element.open), true);
  assert.equal(await page.locator("#demo-detail-title").textContent(), "Classique");
  await page.locator("#demo-next").click();
  assert.equal(await page.locator("#demo-detail-title").textContent(), "Élégance");
  await page.locator("#demo-previous").click();
  assert.equal(await page.locator("#demo-detail-title").textContent(), "Classique");
  await page.keyboard.press("Tab");
  assert.ok(await page.evaluate(() => document.activeElement instanceof HTMLElement));
  await page.locator("#demo-close").click();
  assert.equal(await dialog.evaluate(element => element.open), false);
  await assertNoHorizontalOverflow(page, "galerie CV en téléphone");
  await page.close();
});

test("pages légales: lecture mobile, liens réciproques et absence de débordement", async () => {
  const page = await browser.newPage({ viewport: { width: 320, height: 740 } });
  await page.goto(baseUrl + "/cgv.html");
  assert.equal(await page.locator("h1").textContent(), "Conditions générales de CandidaturePro");
  assert.equal(await page.locator("footer").getByRole("link", { name: "Politique de confidentialité" }).count(), 1);
  assert.match(await page.locator("main").innerText(), /14,99 CHF par mois, sans durée minimale d’engagement/);
  await assertNoHorizontalOverflow(page, "conditions générales en petit écran");
  await page.keyboard.press("Tab");
  assert.ok(await page.evaluate(() => document.activeElement instanceof HTMLElement));

  await page.goto(baseUrl + "/privacy.html");
  assert.match(await page.locator("main").innerText(), /le paiement en ligne public par Stripe n’est pas activé/);
  assert.match(await page.locator("main").innerText(), /Si CandidaturePro active ultérieurement un abonnement en ligne/);
  assert.equal(await page.getByRole("link", { name: "Conditions générales de CandidaturePro" }).count(), 1);
  await assertNoHorizontalOverflow(page, "politique de confidentialité en petit écran");
  await page.close();
});

test("inscription et Premium: accès aux documents légaux sans envoi ni paiement", async () => {
  const guestPage = await browser.newPage({ viewport: { width: 320, height: 740 } });
  const externalRequests = [];
  await guestPage.route("**/app/config.js", route => route.fulfill({
    status: 200,
    contentType: "text/javascript; charset=utf-8",
    body: "window.CANDIDATURE_PRO_CONFIG = Object.freeze({ supabaseUrl: location.origin + '/mock-supabase', supabasePublishableKey: 'fixture-only' });"
  }));
  await guestPage.route("**/mock-supabase/**", route => route.abort());
  await guestPage.route(/^https:\/\/[^/]+\.supabase\.co\/.*/, route => {
    externalRequests.push(route.request().url());
    return route.abort();
  });
  await guestPage.goto(baseUrl + "/app/");
  await guestPage.locator("#guest-signup").click();
  await guestPage.locator("#signup-notice").waitFor({ state: "visible" });
  assert.equal(await guestPage.locator("#signup-notice a").count(), 2);
  assert.equal(await guestPage.locator('#signup-notice a[href="../cgv.html"]').count(), 1);
  assert.equal(await guestPage.locator('#signup-notice a[href="../privacy"]').count(), 1);
  assert.deepEqual(externalRequests, [], "le contrôle de l’inscription ne doit contacter aucun vrai backend");
  await assertNoHorizontalOverflow(guestPage, "notice légale à l’inscription en téléphone");
  await guestPage.close();

  const { page, externalSupabaseRequests } = await openFixture("premium", { width: 320, height: 740 });
  await page.locator("#menu-toggle").click();
  await page.locator('.sidebar .nav-item[data-view="premium"]').click();
  await page.waitForFunction(() => document.querySelector("#premium-view")?.classList.contains("active"));
  assert.equal(await page.locator('#premium-view a[href="../cgv.html"]').count(), 1);
  assert.equal(await page.locator('#premium-view a[href="../privacy"]').count(), 1);
  assert.equal(await page.locator("#premium-checkout").isVisible(), false,
    "aucun checkout public ne doit s’ouvrir pendant ce test");
  assert.deepEqual(externalSupabaseRequests, [], "le parcours Premium reste simulé");
  await assertNoHorizontalOverflow(page, "liens légaux Premium en téléphone");
  await page.close();
});
