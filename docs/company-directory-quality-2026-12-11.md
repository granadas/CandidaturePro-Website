# État de la base entreprises — 11 décembre 2026

Revue en lecture seule de `public.company_directory` dans Supabase. Aucun champ ni enregistrement n’a été modifié ou supprimé. Les vérifications n’ont appelé aucun fournisseur Geoapify, Serper ou Gemini.

## Résultats

| Indicateur | Résultat |
| --- | ---: |
| Fiches | 847 |
| Site web absent | 176 |
| E-mail général absent | 376 |
| E-mail RH absent | 795 |
| Aucune vérification ou vérification de plus de 180 jours | 362 |
| Fiches marquées inactives | 22 |
| Fiches inactives sans motif enregistré | 0 |
| Fiches inactives sans date d’inactivation | 3 |
| Fiches inactives sans date de vérification | 8 |
| Doublons nom + ville après normalisation | 0 groupe / 0 ligne supplémentaire |
| Provenance marquée explicitement Serper | 0 |
| Provenance avec URL marquée `verified-source` | 309 |
| Fiches signalées explicitement non confirmées | 20 |
| Notes de provenance mentionnant explicitement une source tierce | 2 |

L’absence d’URL `verified-source` ne signifie pas automatiquement que la donnée est fausse : les formats de provenance historiques sont hétérogènes. De même, un enregistrement ancien n’est pas une preuve d’inactivité.

## Décisions de qualité

- Aucune fiche inactive n’a été supprimée. Les 22 ont un motif, mais 3 n’ont pas de date d’inactivation et 8 n’ont pas de date de vérification : ces éléments restent à contrôler.
- Les doublons stricts nom/ville normalisés n’ont pas été détectés. Les similitudes par raison sociale, filiale ou changement de nom exigeraient une vérification distincte; elles ne justifient pas une fusion automatique.
- Les 176 sites et 1 171 adresses e-mail manquants ne sont pas complétés à partir de résultats de moteur de recherche. Toute nouvelle valeur doit garder sa source, la date de vérification et le champ exact vérifié; une adresse RH ne doit pas être déduite d’une adresse générale.
- Une absence de résultat dans un registre ne prouve pas qu’une activité est fermée. Les entités non inscrites ou les établissements sous une raison sociale différente peuvent ne pas apparaître.

## Sources publiques gratuites autorisées

Zefix est une référence officielle, mise à jour quotidiennement, pour vérifier les entités inscrites, leur raison sociale, leur siège et leur adresse. L’OFRC indique que Zefix permet des recherches individuelles et qu’on ne peut pas télécharger l’ensemble ou une partie de la base par le service ordinaire. Une API REST existe, avec documentation et accès à demander. Un extrait partiel de certaines entités actives est publié via opendata.swiss/LINDAS.

Ces données sont adaptées à la vérification d’identité juridique, d’adresse et de statut des entités effectivement inscrites; elles ne fournissent pas les e-mails RH et ne constituent pas une preuve d’inactivité lorsqu’une fiche est absente. Le code doit conserver une provenance Zefix distincte et ne pas mélanger ses résultats avec une réponse Serper.

Référence officielle : [OFRC — Registre du commerce, Zefix et Regix](https://www.bj.admin.ch/fr/registre-du-commerce-zefix-et-regix).

## Procédure d’enrichissement proposée

1. Prioriser les fiches non confirmées et celles sans site, par lots modestes.
2. Vérifier l’entité et son statut dans Zefix/FOSC; conserver le nom exact, le siège, le lien consulté et l’horodatage.
3. Chercher site et adresse générale uniquement sur le site officiel de l’entreprise ou d’une autorité compétente. N’enregistrer une adresse que si elle y est publiée explicitement.
4. Ne pas rechercher ou fabriquer une adresse RH à partir d’un motif de nommage. Garder le statut « non publiée » si aucune adresse officielle n’est publiée.
5. Utiliser une source tierce seulement si son droit de réutilisation permet l’usage prévu, avec une provenance explicite. Ne pas stocker de résultats SERP Serper dans le cache partagé; le déploiement actuel filtre déjà les résultats Serper du cache.
6. Marquer une entreprise inactive uniquement sur une preuve positive vérifiable : publication officielle de radiation/liquidation, annonce de fermeture par l’exploitant, ou autre source de première partie fiable. L’absence de site ou de réponse ne suffit pas.
7. Faire vérifier chaque mise à jour d’inactivité par un second contrôle avant exclusion des résultats; ne jamais supprimer la fiche sans justification enregistrée.

