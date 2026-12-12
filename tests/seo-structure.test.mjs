import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
const home = read("../index.html");
const app = read("../app/index.html");
const cvModels = read("../app/cv-modeles.html");

test("the public landing page has a concise search snippet", () => {
  const description = home.match(/<meta name="description" content="([^"]+)"/i)?.[1];
  assert.ok(description);
  assert.ok(description.length <= 160);
});

test("public logo and favicon reference an existing SVG brand asset", () => {
  const logo = read("../assets/logo.svg");
  assert.match(home, /rel="icon" type="image\/svg\+xml" href="assets\/logo\.svg"/);
  assert.equal((home.match(/src="assets\/logo\.svg"/g) || []).length, 2);
  assert.match(logo, /<svg\b[^>]*viewBox="0 0 64 64"/);
});

test("the web app is noindex and uses one canonical URL for login query variants", () => {
  assert.match(app, /<meta name="robots" content="noindex,follow">/i);
  assert.match(app, /<link rel="canonical" href="https:\/\/candidaturepro\.ch\/app\/">/i);
  assert.equal((app.match(/<h1\b/gi) || []).length, 1);
});

test("the public premium CV gallery is indexable and has its own search snippet", () => {
  assert.doesNotMatch(cvModels, /<meta name="robots" content="noindex/i);
  assert.match(cvModels, /<meta name="description" content="[^"]{70,160}"/i);
  assert.match(cvModels, /<link rel="canonical" href="https:\/\/candidaturepro\.ch\/app\/cv-modeles">/i);
  assert.match(cvModels, /href="cv-gallery\.css\?/i);
  assert.doesNotMatch(cvModels, /href="app\.css\?/i);
});

test("robots.txt advertises a sitemap containing public pages only", () => {
  const robots = read("../robots.txt");
  const sitemap = read("../sitemap.xml");
  assert.match(robots, /Sitemap: https:\/\/candidaturepro\.ch\/sitemap\.xml/);
  assert.match(sitemap, /https:\/\/candidaturepro\.ch\/app\/cv-modeles/);
  assert.match(sitemap, /https:\/\/candidaturepro\.ch\/privacy/);
  assert.match(sitemap, /https:\/\/candidaturepro\.ch\/cgv\.html/);
  assert.doesNotMatch(sitemap, /\/app\/?(?:<|\s)/);
});

test("the website no longer advertises or links to a Windows app", () => {
  const privacy = read("../privacy.html");
  const appJs = read("../app/app.js");
  const appReadme = read("../app/README.md");
  assert.doesNotMatch(app, /CandidaturePro_Setup_x64\.exe|Télécharger pour Windows|sur le site comme dans Windows/i);
  assert.doesNotMatch(appJs, /application Windows|application de bureau|sur le site comme dans Windows|Statistiques partagées avec l’application Windows/i);
  assert.doesNotMatch(privacy, /application Windows|stockage sécurisé de Windows|désinstallant l’application/i);
  assert.doesNotMatch(appReadme, /téléchargement Windows|communes à Windows/i);
  assert.match(privacy, /Candidature Pro est un service en ligne/);
  assert.match(appReadme, /outils sont accessibles après connexion/);
});

test("homepage demo filters identify each sample status", () => {
  const statuses = [...home.matchAll(/class="preview-row" data-demo-status="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(statuses, ["sent", "reply", "interview"]);
  assert.ok(home.includes('document.querySelectorAll("[data-demo-status]")'));
});

test("public landing page declares the canonical homepage URL", () => {
  assert.match(home, /<link rel="canonical" href="https:\/\/candidaturepro\.ch\/"\s*\/?\s*>/i);
});

test("the public landing page exposes share metadata and valid WebSite structured data", () => {
  assert.match(home, /<meta property="og:url" content="https:\\/\\/candidaturepro\\.ch\\/"\\s*\\/?\\s*>/i);
  assert.match(home, /<meta property="og:locale" content="fr_CH"\\s*\\/?\\s*>/i);
  assert.match(home, /<meta name="twitter:card" content="summary"\\s*\\/?\\s*>/i);
  const jsonLd = home.match(/<script type="application\\/ld\\+json">([\\s\\S]*?)<\\/script>/i)?.[1];
  assert.ok(jsonLd, "homepage must expose JSON-LD");
  const schema = JSON.parse(jsonLd);
  assert.equal(schema["@context"], "https://schema.org");
  assert.equal(schema["@type"], "WebSite");
  assert.equal(schema.url, "https://candidaturepro.ch/");
  assert.equal(schema.inLanguage, "fr-CH");
});

test("the sitemap lastmod dates reflect the revised public pages", () => {
  const sitemap = read("../sitemap.xml");
  assert.match(sitemap, /<loc>https:\/\/candidaturepro\.ch\/<\/loc><lastmod>2026-12-12<\/lastmod>/);
  assert.match(sitemap, /<loc>https:\/\/candidaturepro\.ch\/privacy<\/loc><lastmod>2026-12-11<\/lastmod>/);
});

test("public Free quota describes the shared company and internet search limit", () => {
  assert.match(home, /Recherches d’entreprises et Internet \/ mois/);
  assert.match(home, /3 recherches par mois au total, entre les recherches d’entreprises et les recherches Internet/);
});
