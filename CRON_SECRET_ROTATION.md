# Rotation du secret cron et contrôle `pg_net`

## État observé le 5 décembre 2026

- Les jobs actifs sont `weekly-job-market-refresh` (ID 1, lundi à 05:00) et `job-market-verify-every-30min` (ID 2, toutes les 30 minutes). Ils appellent `job-market-refresh` et `job-market-verify`.
- Les deux Edge Functions acceptent `JOB_MARKET_CRON_SECRET`. Le code accepte également temporairement `JOB_MARKET_CRON_SECRET_NEXT` afin de permettre une rotation sans pause des jobs.
- La valeur compromise n’est pas incluse ici. Les commandes cron de production contiennent un secret en clair dans leur en-tête. Ne pas lire, copier, afficher ou journaliser cette valeur.
- `pg_net` appartient à `supabase_admin`; le rôle projet `postgres` ne peut pas modifier ses ACL. Les révocations antérieures n’ont pas durci ses objets. Ne pas refaire ces révocations.
- La rotation n’a pas été exécutée : le connecteur Supabase ne peut pas écrire les secrets Edge/Vault ni modifier les commandes cron de façon contrôlée.

## Rotation sans arrêt planifié

À effectuer avec un rôle Owner/Admin du projet. Les jobs restent actifs pendant toute la bascule. Ne lancez aucun job manuellement. Aucun crédit API ne doit être consommé pour ce changement.

1. Générer un nouveau secret aléatoire d’au moins 32 octets dans un gestionnaire de mots de passe ou avec `openssl rand -base64 32`. Ne pas mettre sa valeur dans Git, une commande shell persistante, un ticket ou une conversation.
2. Dans **Edge Functions → Secrets**, ajouter `JOB_MARKET_CRON_SECRET_NEXT` avec cette nouvelle valeur. Ne pas remplacer l’ancien secret à ce stade.
3. Après la fusion du changement qui ajoute le support à deux secrets, déployer les deux Edge Functions `job-market-refresh` et `job-market-verify`. Vérifier dans le Dashboard que les deux déploiements sont terminés. Les appels utilisant l’ancien secret continuent alors de fonctionner; le nouveau est accepté aussi.
4. Dans **Database → Vault**, créer `candidaturepro_job_market_cron_secret_v2` avec la nouvelle valeur, en utilisant le formulaire du Dashboard. Ne jamais saisir la valeur littérale dans du SQL.
5. Dans le SQL Editor, exécuter les deux appels `cron.alter_job` ci-dessous pour remplacer la commande de chaque job, sans changer son ID, son horaire ou son état actif. `cron.alter_job` remplace chaque commande de façon atomique; les appels utilisant l’ancienne commande restent acceptés pendant la bascule.
6. Vérifier seulement les noms, horaires, IDs et états des jobs; ne jamais sélectionner ni afficher `cron.job.command`. Vérifier que les invocations planifiées suivantes obtiennent une réponse réussie sans inspecter les en-têtes ou corps sensibles.
7. Promouvoir la nouvelle valeur en définissant `JOB_MARKET_CRON_SECRET` sur le nouveau secret, puis supprimer `JOB_MARKET_CRON_SECRET_NEXT` dès que les requêtes utilisant l’ancienne commande ont terminé. Les deux commandes cron doivent déjà référencer Vault v2. Ne supprimer l’ancienne valeur d’aucun stockage contrôlé qu’après cette vérification.
8. Si une erreur survient, laisser les jobs actifs et corriger la configuration tout en conservant temporairement les deux clés acceptées. Si une invocation planifiée approche du plafond payant, ne pas la relancer manuellement; attendre la fenêtre suivante ou mettre en pause uniquement après décision explicite.

### SQL pour remplacer les commandes cron

Exécuter après création de l’entrée Vault v2, pendant que les deux jobs restent actifs. Ces commandes ne contiennent aucun secret en clair.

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

Do not query `vault.decrypted_secrets`, `net.http_request_queue.headers`, or the commands in `cron.job` for diagnostic output. Vault protects the value at rest, but `pg_net` temporarily stores the HTTP header while a request is queued. If this temporary copy is unacceptable, ask Supabase Support for a platform-supported alternative before rotating.

## Contrôle `pg_net`

Les appels planifiés ont besoin de `net.http_post` sous `postgres`; ne modifiez pas les ACL gérées par `supabase_admin`. Le durcissement de `pg_net` demande une solution prise en charge par Supabase ou une action de l’équipe plateforme.

## Source et déploiement

La fonction `job-market-verify` était absente du dépôt alors qu’elle était déployée en production; sa source et un test de contrat ont été ajoutés. Le code d’acceptation temporaire des deux secrets est également suivi dans Git, mais ce dépôt ne déploie pas automatiquement les Edge Functions. La fusion seule ne les déploie pas.
