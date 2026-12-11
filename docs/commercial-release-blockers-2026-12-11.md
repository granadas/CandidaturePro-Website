# Préparation au lancement — points bloquants

État préparé le 11 décembre 2026 après lecture du dépôt et contrôles Supabase en lecture seule. Aucun changement de production n’a été appliqué.

## 1. Formule Free : quota contournable par les résultats en cache

Les recherches Free par fournisseur passent par `consume_my_company_search()`, mais l’application interroge d’abord directement `get_cached_company_search()`, `get_geocoded_company_search()` et `get_reusable_company_search()`. Ces fonctions vérifient l’authentification mais ne comptabilisent pas le quota. La limite de 3 recherches par mois n’est donc pas appliquée à toutes les recherches locales/cache, et des appels RPC directs peuvent répéter ces lectures.

### Correction nécessaire

- Introduire une autorisation de recherche atomique, liée à l’utilisateur et à une demande unique, qui comptabilise un seul essai malgré les reprises réseau.
- Servir les recherches en cache via un RPC qui vérifie cette autorisation; retirer aux rôles clients l’exécution directe des anciens RPC non comptabilisés.
- Faire vérifier le même droit par `app-services` avant toute recherche externe, pour empêcher un appel Edge Function direct de contourner le quota.
- Tester Free à 0, 2, 3 et 4 requêtes; Premium; appels RPC et Edge Function directs; répétition d’un même identifiant; concurrence; changement de mois; cache vide/présent.

Cette correction exige un changement de schéma/droits. Elle doit attendre une voie de réconciliation Supabase approuvée; aucune migration déjà refusée n’a été relancée.

## 2. Premium : réserve externe avec un plafond partagé

Les consultations du cache n’utilisent pas de crédit. Les compléments Geoapify/Serper sont soumis à l’enveloppe globale verrouillée de 100 unités; ils ne peuvent donc pas être garantis illimités après épuisement. La page commerciale annonce actuellement « Illimité » pour les recherches entreprises et Internet. La PR #230 propose un budget Premium séparé 70/30, mais reste ouverte, en brouillon et non fusionnable; sa migration ne doit pas être déployée sans réconciliation Supabase.

Un seuil global fixe ne permet pas de garantir un nombre illimité de recherches externes. Le site et l’application précisent maintenant que Premium n’a pas de quota individuel, que les recherches dans le cache n’utilisent pas de crédits API et que les compléments Internet restent soumis au budget partagé de 100 crédits par mois. Une réserve Premium et un message d’indisponibilité externe explicite exigeraient une règle atomique côté base; ne pas appliquer cette migration tant que la réconciliation Supabase n’est pas approuvée.

## 3. CV Premium

Les tests isolés indiquent que l’écriture des variantes CV Premium est bloquée par les politiques RLS de production. Une migration corrective est déjà en attente/refusée; ne pas la rejouer. L’export rendu côté client et l’enregistrement persistant sont deux fonctions différentes. Ne pas présenter l’enregistrement de modèles comme opérationnel tant que la correction serveur n’est pas approuvée et validée.

## 4. Conditions et parcours de paiement

Le brouillon de conditions est dans [conditions-generales-draft.md](conditions-generales-draft.md). Il ne doit pas être publié tant que ne sont pas confirmés : identité juridique et adresse postale de l’exploitant, statut TVA/prix final, modalités réelles de paiement manuel, date de début, résiliation/remboursement, droit applicable et for.

La page publique explique que Premium est activé manuellement et que le futur paiement en ligne n’est pas encore disponible. Le texte de l’application a été corrigé pour ne plus affirmer un renouvellement automatique ou une résiliation en libre-service déjà actifs. Les paiements réels et Stripe live restent désactivés.

Avant d’activer un checkout, le site devra présenter les conditions près de l’action de commande, les rendre consultables/enregistrables, recueillir l’acceptation et envoyer une confirmation électronique. Ces points sont décrits par le [SECO](https://www.seco.admin.ch/fr/commerce-electronique) et ses recommandations sur les [conditions avant l’achat](https://www.seco.admin.ch/fr/avant-l-achat-et-conclusion-du-contrat).

## 5. Sécurité et état Supabase

- Projet Supabase : actif, moteur PostgreSQL 17.6, forfait Free confirmé par le tableau de bord.
- Advisors : aucun avertissement de performance ou de santé au seuil `warning`. Des avertissements de sécurité restent visibles : protection contre les mots de passe compromis désactivée et 48 fonctions `SECURITY DEFINER` exécutables par `authenticated`. La revue en lecture seule a trouvé une vérification d’identité ou de rôle dans les 48 fonctions; aucune révocation globale ne serait sûre sans évaluation fonction par fonction. Aucune politique n’a été changée.
- La documentation Supabase consultée confirme que la protection contre les mots de passe compromis est réservée au forfait Pro ou supérieur. Elle n’a pas été activée afin de conserver le forfait Free.
- La PR #230 n’a pas été fusionnée. Aucune migration n’a été appliquée et aucune configuration de production n’a été changée.

## 6. Ordre recommandé de mise en service

1. Obtenir l’identité/adresse légale et compléter puis valider les conditions; corriger l’identification du responsable dans la politique de confidentialité.
2. Faire approuver par Supabase une voie de réconciliation des migrations et droits existants.
3. Corriger et tester le quota Free sur cache et sources externes, puis corriger RLS CV Premium.
4. Valider la réserve Premium dans les tests PostgreSQL isolés, puis confronter le comportement réel au texte commercial.
5. Réaliser les vérifications fonctionnelles finales sans appels payants ni vrais e-mails.
6. N’activer une souscription qu’après une confirmation explicite du propriétaire; garder la facturation réelle désactivée jusque-là.

