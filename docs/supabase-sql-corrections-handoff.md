# Dossier de reprise — corrections SQL CandidaturePro

État vérifié le 7 décembre 2026. Aucune migration refusée n'a été relancée après le dernier refus. Aucun accès utilisateur, donnée de production, crédit API ni e-mail n'est utilisé par les tests.

## 1. Modèles CV Premium

Migration préparée : [20261129220000_align_premium_cv_template_policy_with_editor.sql](https://github.com/granadas/CandidaturePro-Website/blob/main/supabase/migrations/20261129220000_align_premium_cv_template_policy_with_editor.sql).

Différence constatée : l'éditeur et son enregistrement utilisent classic, elegance, prestige et signature. La politique de production n'autorise classic et les anciens alias Premium modern et compact. Elle rejette donc l'insertion et la mise à jour des trois modèles Premium actuels. L'export est rendu côté client ; il n'écrit pas la variante et n'est pas la cause du rejet RLS.

La migration préparée remplace seulement les deux politiques restrictives INSERT/UPDATE. Classic reste ouvert aux utilisateurs connectés. Les autres modèles, y compris les alias historiques, restent conditionnés par l'identité du propriétaire, le plan Premium et l'absence d'expiration. Elle n'accorde aucun droit Premium aux comptes Free.

Risque : aucun changement de données ni de droits généraux de table ; des comptes Premium actifs pourront enregistrer les modèles actuels. Un compte Free, Premium expiré ou un autre propriétaire restera refusé.

## 2. Écriture du cache entreprises

Migration préparée : [20261205133000_allow_service_role_company_cache_rpcs.sql](https://github.com/granadas/CandidaturePro-Website/blob/main/supabase/migrations/20261205133000_allow_service_role_company_cache_rpcs.sql).

Cause : app-services appelle remember_geocoded_company_search avec la clé service_role. Dans ce contexte auth.uid() vaut NULL. Les définitions de production lèvent une erreur à ce seul motif, bien que l'ACL autorise service_role et refuse anon/authenticated.

La migration remplace les deux fonctions et admet le cas auth.uid() NULL uniquement si auth.role() vaut service_role. CREATE OR REPLACE conserve l'ACL existante ; le test la vérifie avant et après. Les structures utilisées par cette définition existent en production. L'application officielle de cette migration a toutefois été refusée. Le repli déjà fusionné et déployé dans app-services conserve les résultats de recherche quand l'écriture du cache échoue ; il ne remplit pas le cache.

Risque : seules les RPC déjà réservées au serveur peuvent écrire le cache ; leurs traitements de validation et de filtrage restent dans les définitions de la migration. Les appels de test avec entreprises fictives se déroulent dans une base jetable puis sont annulés.

## 3. Tests PostgreSQL

Le workflow [sql-correction-postgres.yml](https://github.com/granadas/CandidaturePro-Website/blob/main/.github/workflows/sql-correction-postgres.yml) démarre son propre PostgreSQL 17 et applique les deux migrations à des tables et rôles fictifs. Il teste :

- l'insertion et la modification des quatre modèles par un compte Premium actif ;
- le modèle Classic pour Free, et le rejet des modèles Premium/alias pour Free, Premium expiré et propriétaire différent ;
- le contexte service_role avec auth.uid() NULL, l'écriture simulée des deux RPC et la conservation de ses droits ;
- le refus d'exécution des RPC par authenticated et anon.

Lancer ce test uniquement avec CANDIDATURE_SQL_TEST_DATABASE_URL pointant sur une base de test nommée exactement candidaturepro_sql_test. Le job GitHub utilise cette base isolée ; la suite habituelle saute ce test en l'absence de cette variable.

## 4. Historique et contrôles

Le registre Supabase contient 71 entrées ; GitHub contient 42 scripts. Huit scripts n'ont pas de nom identique dans le registre. Les effets de cinq sont déjà présents sous d'autres noms : table user_applications, colonne source_url, jeton de claim, restrictions des fonctions internes et normalisation du rayon. Pour la migration de restriction du cache, les révocations ACL sont présentes, mais la condition de rôle dans le corps SQL ne l'est pas. Les deux écarts fonctionnels restants sont les politiques CV et l'acceptation du service_role par le writer cache.

Le refus exact n'est pas visible dans le connecteur : le retour est seulement « Migration was declined. » Aucun motif n'est accessible ici. Ne pas réessayer via SQL Editor, CLI, ou fusion de branche pour contourner ce refus. La documentation Supabase décrit le flux officiel de migrations ; la page Support permet de demander le motif du contrôle et la voie d'autorisation acceptée. Aucun historique de production n'a été renommé, réparé ou rejoué.

## 5. Procédure officielle recommandée et vérifications après accord

1. Ouvrir le projet Supabase et demander au support le motif détaillé des refus pour les deux migrations et une procédure officiellement approuvée. Fournir les liens vers les fichiers ci-dessus et indiquer que le repli cache est déployé, que ses ACL sont déjà limitées au serveur et que la migration ne doit pas élargir les droits clients.
2. Ne lancer aucune migration tant que le support/contrôle n'a pas confirmé la voie approuvée.
3. Une fois la voie autorisée confirmée, appliquer d'abord la migration CV, puis la migration cache, via le flux officiel documenté et depuis la branche principale synchronisée. Ne pas utiliser migration repair : les effets déjà présents ont été identifiés et les entrées de production doivent rester intactes.
4. Après application CV, relire les politiques INSERT/UPDATE de public.web_cv_variants et vérifier la présence de classic plus elegance/prestige/signature, avec condition plan Premium actif, user_id = auth.uid(), et expiration respectée.
5. Après application cache, vérifier has_function_privilege : service_role doit être true et authenticated/anon false pour les trois RPC d'écriture. Lire pg_get_functiondef des deux writers pour vérifier la garde auth.uid() NULL ET auth.role() = service_role.
6. Lancer le workflow PostgreSQL de ce dépôt. Si un smoke test en production est demandé par le support, le faire avec une transaction explicite et ROLLBACK, un secteur et une ville synthétiques, et une liste vide ; ne jamais employer une vraie recherche utilisateur.
7. Vérifier la dernière ligne de supabase_migrations.schema_migrations et conserver les noms/versions attribués par le flux officiel. Vérifier les logs Supabase et le retour de sauvegarde d'un CV Premium de test avant de clôturer.

Pages officielles utiles : [Projet Supabase](https://supabase.com/dashboard/project/jmzyomfflghwwrqceopm), [Migrations Supabase](https://supabase.com/docs/guides/deployment/database-migrations), [Support Supabase](https://supabase.com/support).

## 6. État de la table appareil actif et répétition isolée

L'introspection en lecture seule de production a relevé pour public.account_active_sessions : user_id uuid NOT NULL comme clé primaire, session_token uuid NOT NULL avec une contrainte CHECK excluant l'UUID nul, activated_at timestamptz NOT NULL DEFAULT now(), et une clé étrangère vers auth.users(id) avec ON DELETE CASCADE. Un seul index de clé primaire est présent. RLS est activée et forcée, sans politique; anon et authenticated n'ont aucun droit sur la table. service_role possède actuellement ALL, y compris TRUNCATE, REFERENCES et TRIGGER.

La migration de l'appareil actif utilise CREATE TABLE IF NOT EXISTS puis installe claim/is/close en SECURITY DEFINER avec search_path vide, garde auth.role() = service_role, et droits EXECUTE accordés uniquement à service_role. Le test isolé vérifie la base vierge et le schéma de table ci-dessus, conserve une ligne existante pendant l'installation des RPC, puis applique la migration de suivi qui réduit le droit de table de service_role à SELECT/INSERT/UPDATE/DELETE. Aucun accès client n'est ajouté. La fonctionnalité côté application reste désactivée; ne pas l'activer tant que le parcours serveur complet et la procédure de récupération de session n'ont pas été approuvés.

La correction CV de la PR #222 est également testée contre la politique restrictive observée en production. La suite couvre maintenant INSERT et UPDATE : un Premium actif peut enregistrer les trois modèles, les comptes Free et Premium expirés sont refusés, et un propriétaire ne peut pas modifier la ligne d'un autre compte. Ces résultats proviennent exclusivement de PostgreSQL jetable.

## 7. Ordre des migrations et verrou de déploiement

L'ordre chronologique pertinent du dépôt est : 20261129220000 (CV initial, refus signalé), 20261205133000 (RPC cache, refus signalé), 20261205180000 (RPC/table appareil actif), puis 20261206232000 (correction CV de la PR #222) et 20261206232500 (réduction des droits de la table appareil actif). La correction CV et la réduction de droits sont des migrations en avant; aucun script historique n'est réécrit. Les tests reproduisent l'état observé et ne suppriment/modifient aucune donnée de production.

La page Supabase Settings > Integrations affichait GitHub non connecté lors de la revue du 7 décembre 2026. Le dépôt ne contient pas de workflow GitHub Actions de déploiement SQL : ses workflows SQL lancent uniquement PostgreSQL isolé. La fusion de la PR ne déclenche donc pas actuellement l'application de migrations Supabase via l'intégration GitHub. Cela ne constitue pas une autorisation de déploiement ultérieur. Recontrôler ce réglage avant fusion de toute PR contenant des migrations et avant toute synchronisation manuelle.

## 8. Procédure progressive après accord officiel

1. **Préflight et arrêt sûr.** Obtenir de Supabase la procédure écrite qui traite les deux refus et l'ordre des migrations en attente. Comparer à nouveau le registre et les définitions live en lecture seule. Si une ancienne migration refusée reste en attente, ne pas lancer une commande globale qui pourrait la rejouer. Arrêter si le mécanisme officiel ne permet pas de cibler/réconcilier la séquence sans rejouer un refus.
2. **Sauvegarde récupérable.** Avant SQL de production, créer une sauvegarde via une méthode disponible et autorisée sur le forfait Free, puis vérifier qu'elle peut être restaurée dans un environnement isolé. Conserver séparément les définitions pré-changement des politiques, fonctions, grants et table concernés. Si aucune sauvegarde restaurable ne peut être obtenue, ne pas déployer.
3. **Canari hors production.** Rejouer, dans l'ordre accepté par Supabase, les migrations applicables sur une base isolée vierge puis sur la reproduction du schéma live. Vérifier les mêmes assertions du workflow CI et comparer les catalogues avant/après. Aucune vraie recherche, aucun utilisateur réel, aucun envoi d'e-mail ni paiement.
4. **Application contrôlée.** N'appliquer qu'une migration à la fois par le flux explicitement approuvé, avec une sauvegarde vérifiée et une fenêtre de surveillance. Lire immédiatement les politiques/fonctions/grants résultants et les logs. Arrêt immédiat si le résultat diverge du diff attendu, si un rôle client gagne un droit, si une donnée préexistante change/disparaît, ou si une erreur apparaît.
5. **Retour arrière.** Les migrations CV et grants ne suppriment pas de lignes. La politique précédente peut être restaurée par une migration inverse approuvée, mais cela rébloquerait l'enregistrement des modèles Premium; ne pas revenir en arrière si de nouvelles variantes concernées existent sans plan de compatibilité. Pour les grants, restaurer seulement les droits DML nécessaires; ne pas réaccorder TRUNCATE/REFERENCES/TRIGGER. Une restauration de sauvegarde complète n'est qu'un dernier recours après confirmation de son impact sur les écritures intervenues depuis la sauvegarde.
6. **Validation fonctionnelle limitée.** Après accord explicite seulement, vérifier une sauvegarde CV Premium contrôlée et les définitions/ACL des RPC. Les vérifications de droits s'effectuent par lecture de catalogues; n'exécuter aucune recherche qui consomme des crédits. L'appareil actif reste désactivé tant que l'intégration serveur complète et sa stratégie de reconnexion ne sont pas validées.

La migration de restriction des droits est réversible techniquement, mais restaurer ALL serait un recul de sécurité et n'est pas le retour arrière recommandé. Aucun changement de production n'est autorisé par cette procédure tant que le support n'a pas répondu.
