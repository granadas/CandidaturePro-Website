# Deployment readiness — 7 December 2026

## Supabase `app-services`

Production reports version 46. The matching repository source differs in two functional areas:

- The active-session action handlers exist in `main` and are guarded by `SINGLE_DEVICE_SESSION_ENABLED === "true"`. With the flag false, the handler reports the feature disabled without invoking the active-session RPCs. The client configuration also defaults the feature off.
- The shared company-cache write filters candidates by Geoapify provenance, preserving the PR #229 rule that Serper results are never placed in the shared cache.

Do not deploy this bundle yet. The production flag's value cannot be verified or set with the currently available safe access, and the migration ledger is behind the repository migration set, including migrations held for Supabase support. A deployment could combine unrelated schema assumptions. Keep single-device sessions disabled; do not activate or deploy the session path until the flag is confirmed false and the session RPC/migration reconciliation is approved. No existing sessions were modified by this review.

## Cloudflare public site

The public site returned HTTP 200 and the deployed app bundle contains the company-search freshness/attribution behavior associated with PRs #223/#224. The later cache-busting change is present as well. This confirms those frontend changes are publicly visible; no Cloudflare settings or secrets were changed.

## Gemini guard

The shared guard migration and five function wrappers are source-only. The migration defaults to disabled and zero budget, and each function requires `GEMINI_AI_ENABLED=true` before dispatch. Do not deploy the migration or functions until the isolated PostgreSQL CI passes, Supabase gives an approved reconciliation path, and the owner configures the budget and required billing status.

## API-credit priority

The existing 100-unit global ceiling remains unchanged. A guaranteed Premium reserve requires an owner-selected reserve size and explicit borrowing policy; lower-priority consumers cannot safely borrow that protected reserve if Premium demand must always be served. No allocation change is applied by this preparation.

## Non-destructive quarantine for legacy shared-cache rows

Production contains 1,479 rows with an empty source field and no reliable provenance. Keep every row and its values intact. The approved code path writes only eligible Geoapify results; that does not prove historical rows are eligible.

After Supabase approves the migration reconciliation, introduce `shared_cache_eligible boolean NOT NULL DEFAULT false`. This quarantines existing rows. A service-role-only writer may set the flag true only after validating provenance; users must not be able to set it. Require the flag in every shared-cache read RPC. Do not infer eligibility from the current `source` value because it may contain mixed provider metadata. Verify row counts before and after, confirm all 1,479 legacy rows remain unchanged and quarantined, and test grants/RLS. The curated company directory and transient provider results remain available.

This is a forward-only proposal, not an applied change. Do not run it until Supabase approves the reconciliation procedure. No cache rows have been deleted or modified.

## Final release and rollback order

1. **Preflight:** confirm a recoverable database backup/PITR point, current migration ledger, GitHub integration deployment setting, and production function versions. Abort while the schema ledger mismatch or automatic-deploy behavior is unresolved.
2. **Reconcile schema:** only after written Supabase approval, rehearse the approved forward-only steps in an isolated clone, then production. Verify CV Premium policies, cache writer's service-role path, legacy-cache quarantine, and the active-session table/RPC contract. Keep `SINGLE_DEVICE_SESSION_ENABLED=false`; keep Gemini budget and kill switches off.
3. **Deploy server code separately:** deploy the targeted `app-services` provenance fix by itself. Confirm version/JWT verification, Serper exclusion, quarantined rows excluded from cache reads, and local search fallback. Do not bundle session or payment changes.
4. **Prepare Gemini disabled:** after migration CI and billing eligibility/prices are confirmed, deploy guarded functions with the environment gate false and DB switch off. Verify non-authenticated/non-Premium rejection and that mock probes do not dispatch to Gemini. Enabling it requires a separate explicit owner decision.
5. **Isolated validation:** test CV save/render/pagination, cache writes/provenance, API-credit concurrency with Premium 70/Free+automation 30 and global maximum 100, five Gemini endpoints with mocks, and local search. No live payment, e-mail, or paid provider call.
6. **Stop conditions:** stop and restore the prior code version if data changes unexpectedly, `anon` or `authenticated` gains writer execution, quarantined rows appear in shared results, any existing session changes, Serper data enters shared persistence, usage exceeds 100, or Gemini dispatches while either guard is off.
7. **Rollback:** revert application/Edge Function code to the recorded prior version. Leave additive schema and quarantined rows intact; do not drop columns, rewrite migration history, or replay refused migrations. Restore a database backup only under the approved recovery procedure. Keep single-device, Gemini, and Stripe live switches off.

Do not merge PR #230 while Supabase's GitHub “Deploy to production” setting is unknown. Supabase documents that enabling it can apply migrations and deploy declared Edge Functions on merge, so the current lack of setting visibility leaves the production side effect unbounded.
