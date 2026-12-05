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

  page.on("request", request => {
    if (new URL(request.url()).hostname.endsWith(".supabase.co")) {
      externalSupabaseRequests.push(request.url());
    }
  });

  await page.route("**/app/config.js", route => route.fulfill({
    status: 200,
    contentType: "text/javascript; charset=utf-8",
    body: "window.CANDIDATURE_PRO_CONFIG = Object.freeze({ supabaseUrl: location.origin + '/mock-supabase', supabasePublishableKey: 'fixture-only' });"
  }));

  await page.route("**/mock-supabase/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    const endpoint = url.pathname.replace("/mock-supabase", "");
    const method = request.method();
    let payload = [];
    let status = 200;

    if (endpoint === "/rest/v1/profiles") {
      payload = [{
        id: "00000000-0000-4000-8000-000000000001",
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
      payload = { replies: 2, followups: 1, interviews: 1 };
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
      payload = body.action === "status"
        ? { configured: true, connected: true }
        : { sent: true, message_id: "fake-provider-message-id" };
    } else if (endpoint === "/functions/v1/stripe-live-billing" ||
               endpoint === "/functions/v1/stripe-sandbox-billing") {
      payload = { available: false, mode: "unavailable" };
    } else if (endpoint.endsWith("/functions/v1/app-services")) {
      status = 403;
      payload = { message: "Quota Free simulé atteint (3/3)." };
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
      id: "00000000-0000-4000-8000-000000000001",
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
  return { page, writes, externalSupabaseRequests, providerRequests };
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
  assert.match(await page.locator(".search-foot").textContent(), /Gratuit : 3 recherches d’entreprises et Internet par mois au total/);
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
