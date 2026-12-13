import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
const app = read("../app/index.html");
const home = read("../index.html");
const terms = read("../docs/conditions-generales-draft.md");

test("Premium page states the current manual activation and disabled public billing accurately", () => {
  assert.match(app, /14,99 CHF par mois/);
  assert.match(app, /traitées manuellement après confirmation/);
  assert.match(app, /ne déclenche pas de paiement automatique/);
  assert.doesNotMatch(app, /est renouvelé automatiquement chaque mois/);
  assert.doesNotMatch(app, /résilier à tout moment depuis votre espace/);
});

test("public Premium offer preserves the agreed price and describes current payment accurately", () => {
  assert.match(home, /14,99 CHF/);
  assert.match(home, /Activation Premium actuellement traitée manuellement/);
  assert.match(home, /Aucun paiement récurrent n’est activé sur le site/);
  assert.match(home, /Sans quota individuel\*/);
  assert.match(home, /plafonné à 100 crédits par mois/);
  assert.doesNotMatch(home, /renouvelé automatiquement jusqu’à résiliation/);
});

test("public Premium comparison does not advertise unfinished CV templates as available", () => {
  assert.match(home, /CV avancés \/ ATS/);
  assert.match(home, /En finalisation/);
  assert.match(home, /Les modèles CV avancés ne sont pas encore inclus dans Premium/);
});

test("public quota copy preserves the free monthly offer and explains the shared premium ceiling", () => {
  assert.match(home, /3 recherches par mois au total/);
  assert.match(app, /Free : 3 recherches\/mois au total/);
  assert.match(app, /100 crédits\/mois/);
});

test("unpublished terms draft records legal identity and quota blockers", () => {
  assert.match(terms, /brouillon interne, non publiable et non contractuel/);
  assert.match(terms, /Identité juridique de l’exploitant/);
  assert.match(terms, /fonctions de lecture du cache/);
  assert.match(terms, /CHF 14\.99 par mois/);
});
