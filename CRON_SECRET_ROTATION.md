# Rotation du secret cron et contrôle pg_net

## Constat vérifié le 30 novembre 2026

- Les deux tâches actives sont `weekly-job-market-refresh` (job 1, lundi à 05:00) et `job-market-verify-every-30min` (job 2, toutes les 30 minutes). Elles s’exécutent sous le rôle `postgres` et appellent respectivement `job-market-refresh` et `job-market-verify`.
- Les deux fonctions lisent le secret Edge Function `JOB_MARKET_CRON_SECRET` depuis l’en-tête `x-job-market-secret`.
- `pg_net` est en version 0.20.4. Ses fonctions, tables et séquence appartiennent à `supabase_admin`; la session SQL du projet est `postgres`, sans privilège superutilisateur et sans appartenance à `supabase_admin`.
- Les droits PUBLIC restent présents sur le schéma et les objets de `net`. Les révocations précédentes n’ont pas modifié ces ACL. Supabase indique que les révocations de privilèges sur les objets `pg_net` ne prennent pas effet et que ces tables ne peuvent pas recevoir de politiques RLS propres au projet.

## Remplacement du secret compromis

Le secret n’est volontairement pas inclus dans ce fichier, dans une commande SQL ni dans un commentaire Git.

1. Générer un nouveau secret aléatoire d’au moins 32 octets dans un gestionnaire de mots de passe ou localement avec `openssl rand -base64 32`.
2. Dans Supabase Dashboard → Edge Functions → Secrets, remplacer `JOB_MARKET_CRON_SECRET` par cette nouvelle valeur.
3. Dans Database → Vault, enregistrer **la même valeur** avec le nom `candidaturepro_job_market_cron_secret_v2`. Utiliser l’interface Vault afin que la valeur n’apparaisse pas dans l’historique SQL.
4. Mettre à jour les deux commandes cron avec le SQL ci-dessous. La commande contient uniquement le nom de l’entrée Vault; elle ne contient pas le secret en clair.
5. Vérifier les noms, horaires, état actif et l’usage de Vault dans `cron.job` sans sélectionner ni afficher la colonne `command`. Vérifier ensuite les exécutions et les journaux Edge sans afficher les en-têtes HTTP ni les lignes de `net.http_request_queue`.
6. Supprimer l’ancienne valeur si elle existe dans Vault ou dans tout autre gestionnaire. Ne pas réutiliser l’ancien secret.

Le remplacement de la valeur Edge avant la modification des tâches peut faire échouer temporairement leur authentification; elles n’enverront alors aucune recherche. Le plafond global actuel bloque aussi les nouveaux appels payants jusqu’à la remise à zéro mensuelle.

### SQL préparé pour remplacer les commandes cron

À exécuter après avoir créé l’entrée Vault et mis à jour le secret Edge. Les deux tâches conservent leurs identifiants, horaires, base et utilisateur.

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
```

Le secret déchiffré est placé dans la file pg_net comme en-tête de requête pendant l’envoi. Vault protège la valeur stockée au repos, mais ne chiffre pas la copie temporaire dans la file.

## pg_net : dépendances et limite d’application

Les appels planifiés ont besoin de `net.http_post` sous `postgres`; les droits du schéma, de la fonction et de la séquence de file doivent donc rester compatibles avec les deux jobs. Toutefois, l’instance ne permet pas à `postgres` de modifier les ACL appartenant à `supabase_admin`. Les opérations `REVOKE` exécutées par les migrations précédentes n’ont pas réduit les droits PUBLIC.

Ne pas appliquer une nouvelle migration `REVOKE` identique : elle ne corrigerait pas la situation. Le durcissement des ACL de `pg_net` requiert une solution prise en charge par Supabase ou une action de l’équipe plateforme. La rotation du secret et son retrait des commandes cron restent les mesures disponibles au niveau du projet.

Pour toute vérification future, ne pas sélectionner `cron.job.command`, `net.http_request_queue.headers` ou la vue déchiffrée Vault dans les résultats destinés aux journaux.
