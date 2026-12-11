import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
const cgv = read("../cgv.html");
const privacy = read("../privacy.html");
const home = read("../index.html");
const app = read("../app/index.html");
const sitemap = read("../sitemap.xml");

test("CGV preserve the validated identity and current manual Premium terms", () => {
  assert.match(cgv, /Bruno Almeida<\/strong>, Avenue Ernest-Pictet 16, 1203 Genève, Suisse/);
  assert.match(cgv, /jobrufali@gmail\.com/);
  assert.match(cgv, /n’est pas assujetti à la TVA suisse/);
  assert.match(cgv, /14,99 CHF par mois, sans durée minimale d’engagement/);
  assert.match(cgv, /s’active manuellement/);
  assert.match(cgv, /ne déclenche aucun prélèvement automatique/);
  assert.match(cgv, /se renouvelle ensuite automatiquement chaque mois/);
});

test("CGV describe cancellation, refunds and failed renewal as approved", () => {
  assert.match(cgv, /arrêter le renouvellement à tout moment/);
  assert.match(cgv, /jusqu’à la fin de la période déjà payée/);
  assert.match(cgv, /sans remboursement au prorata/);
  assert.match(cgv, /double prélèvement ou d’erreur de facturation/);
  assert.match(cgv, /ne déclenche pas de remboursement automatique/);
  assert.match(cgv, /repasse au forfait Free à l’expiration de la période payée/);
  assert.match(cgv, /ne supprime pas vos données personnelles/);
});

test("privacy notice separates the current manual process from future Stripe processing", () => {
  assert.match(privacy, /le paiement en ligne public par Stripe n’est pas activé/);
  assert.match(privacy, /activé manuellement/);
  assert.match(privacy, /aucun prélèvement Stripe récurrent/);
  assert.match(privacy, /Si CandidaturePro active ultérieurement un abonnement en ligne/);
  assert.match(privacy, /identifiants client et abonnement Stripe/);
  assert.match(privacy, /numéro complet de la carte ni son code de sécurité/);
  assert.match(privacy, /Avant l’activation du paiement public/);
  assert.match(privacy, /suppression ne résilie pas nécessairement la relation de paiement auprès de Stripe/);
  assert.match(privacy, /Bruno Almeida, Avenue Ernest-Pictet 16, 1203 Genève, Suisse/);
});

test("legal links are reachable from the footer, Premium offer, account and signup", () => {
  assert.match(home, /href="\/cgv\.html">Conditions générales/);
  assert.match(home, /href="\/privacy">Politique de confidentialité/);
  assert.match(app, /href="\.\.\/cgv\.html">conditions générales/);
  assert.match(app, /href="\.\.\/privacy"[^>]*>politique de confidentialité/);
  assert.match(cgv, /href="\/privacy">politique de confidentialité/);
  assert.match(privacy, /href="\/cgv\.html">Conditions générales de CandidaturePro/);
});

test("CGV page is indexable, canonical and included in the sitemap", () => {
  assert.match(cgv, /<html lang="fr-CH">/);
  assert.match(cgv, /<link rel="canonical" href="https:\/\/candidaturepro\.ch\/cgv\.html">/);
  assert.match(cgv, /<meta name="description" content="[^"]{70,160}">/);
  assert.equal((cgv.match(/<h1\b/gi) || []).length, 1);
  assert.match(sitemap, /<loc>https:\/\/candidaturepro\.ch\/cgv\.html<\/loc><lastmod>2026-12-11<\/lastmod>/);
  assert.match(privacy, /<link rel="canonical" href="https:\/\/candidaturepro\.ch\/privacy">/);
});
