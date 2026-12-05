# Rotation du secret cron et contrôle pg_net

## Constat vérifié le 5 décembre 2026

- Les jobs actifs sont `weekly-job-market-refresh` (ID 1, lundi à 05:00) et `job-market-verify-every-30min` (ID 2, toutes les 30 minutes). Ils appellent `job-market-refresh` et `job-market-verify`.
- Les deux Edge Functions lisent `JOB_MARKET_CRON_SECRET` et vérifient l’en-tête `x-job-market-secret`.
- Le connecteur Supabase actuel ne permet ni d’écrire les secrets Edge/Vault, ni de modifier les commandes cron de façon contrôlée. La rotation n’a donc pas été exécutée.
- La valeur compromise n’est pas incluse ici. Les deux commandes cron de production contiennent encore un secret en clair dans leur en-tête. Ne pas lire, copier, afficher ou journaliser cette valeur.
- `pg_net` appartient à `supabase_admin`; le rôle projet `postgres` ne peut pas modifier ses ACL. Les révocations antérieures n’ont pas durci ses objets. Ne pas refaire ces révocations.

## Procédure de rotation à faire dans le Dashboard Supabase

À effectuer avec un rôle Owner/Admin du projet. Les actions SQL sont limitées à `cron.alter_job` et `vault.create_secret`; aucune migration de schéma n’est requise.

1. Générer un nouveau secret aléatoire d’au moins 32 octets dans un gestionnaire de mots de passe ou localement avec `openssl rand -base64 32`. Ne pas le mettre dans Git, une commande shell persistante, un ticket ou une conversation.
2. Dans **Database → Cron Jobs**, désactiver les jobs ID 1 et 2. Vérifier uniquement leur nom, horaire et état inactif; ne pas afficher la colonne `command`. Cela évite toute exécution avec l’ancien secret pendant la bascule.
3. Dans **Edge Functions → Secrets**, définir `JOB_MARKET_CRON_SECRET` à la nouvelle valeur.
4. Dans **Database → Vault**, créer le secret `candidaturepro_job_market_cron_secret_v2` avec la même valeur. Utiliser l’interface Vault; ne jamais saisir la valeur littérale dans du SQL.
5. Avec le SQL ci-dessous, remplacer les deux commandes des jobs. Elles utilisent le nom Vault, jamais la valeur en clair. Garder les jobs inactifs pendant cette étape.
6. Vérifier sans exposer `cron.job.command` que les deux jobs gardent leurs IDs et horaires et que leurs commandes font référence à Vault. Ne pas afficher `vault.decrypted_secrets`, `net.http_request_queue.headers` ou les en-têtes dans les journaux.
7. Réactiver les deux jobs. Ne pas lancer de job manuellement. Attendre une exécution planifiée normale et vérifier le statut de réponse sans afficher les en-têtes. Si le plafond des appels payants est atteint ou si les journaux montrent une erreur, laisser le job de refresh désactivé jusqu’au diagnostic.
8. Après validation, supprimer l’ancienne valeur si elle existe dans Vault ou dans tout autre stockage contrôlé. Ne jamais réutiliser l’ancien secret.

Pendant le bref arrêt, un rafraîchissement planifié peut être manqué; aucune exécution manuelle ne doit être utilisée pour le rattraper. L’activation des secrets Edge prend effet immédiatement, donc les jobs doivent rester inactifs jusqu’à ce que leurs commandes aient été changées.

### SQL à exécuter dans le SQL Editor après création de l’entrée Vault

Ces commandes conservent les IDs, horaires, base et utilisateur des deux jobs. Les appeler alors que les jobs sont inactifs.

```sql
select cron.alter_job(
  job_id := 1,
  command := $job$
    select net.http_post(
      url := 'https://jmzyomfflghwwrqceopm.supabase.co/functions/v1/job-market-refresh',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-job-market-secret',
        (select decrypted_secret
         from vault.decrypted_secrets
         where name = 'candidaturepro_job_market_cron_secret_v2')
      ),
      body := '{}'::jsonb
    );
  $job$
);

select cron.alter_job(
  job_id := 2,
  command := $job$
    select net.http_post(
      url := 'https://jmzyomfflghwwrqceopm.supabase.co/functions/v1/job-market-verify',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-job-market-secret',
        (select decrypted_secret
         from vault.decrypted_secrets
         where name = 'candidaturepro_job_market_cron_secret_v2')
      ),
      body := '{}'::jsonb
    );
  $job$
);

-- Réactiver seulement après les vérifications sans divulguer les commandes.
select cron.alter_job(job_id := 1, active := true);
select cron.alter_job(job_id := 2, active := true);
```

Le secret déchiffré est placé temporairement dans la file pg_net comme en-tête HTTP. Vault protège la valeur stockée au repos, mais ne chiffre pas cette copie temporaire. Si ce risque temporaire est inacceptable, demander à Supabase Support une procédure prise en charge côté plateforme avant la rotation.

## Synchronisation du code et contrôle pg_net

La fonction `job-market-verify` active en production était absente du dépôt GitHub. Son code déployé est désormais ajouté sous `supabase/functions/job-market-verify/index.ts` avec un test de contrat. Cette synchronisation de source ne redéploie pas la fonction et ne change pas la production.

Les appels planifiés ont besoin de `net.http_post` sous `postgres`; ne pas modifier les ACL gérées par `supabase_admin`. Le durcissement de `pg_net` demande une solution prise en charge par Supabase ou une action de l’équipe plateforme.

Pour toute vérification future, ne pas sélectionner `cron.job.command`, `net.http_request_queue.headers` ou la vue déchiffrée Vault dans les résultats destinés aux journaux.
