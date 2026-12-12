# PR #230 / #232 integration plan

## Proposed integration branch

`codex/pr230-pr232-integration` is a review branch based on the `main` commit used by PR #232. It contains the proposed changes from PR #232 and the relevant changes from PR #230, reconciled in the overlapping application service and validation workflow. It is not a production deployment branch.

## Dependencies and duplicate-integration rule

- PR #230 (`feature/gemini-global-guard`) contains the shared Gemini budget guard, the 70/30 API credit allocation, and its tests. It was based on an older `main` commit.
- PR #232 (`codex/free-search-cache-quota-guard`) contains the server-side company-cache quota guard and its migration. It is based on the newer `main` commit and is the base of this integration branch.
- This integration PR includes both feature sets, plus a reconciled `app-services` implementation and combined checks. It therefore supersedes the overlapping file changes from PR #230 and PR #232 for any eventual integration.

Do not merge this PR together with either source PR. If this integration PR is accepted, close the two source PRs as superseded; do not cherry-pick or reapply their commits afterward. If the integration PR is declined, keep the source PRs separate and manually port only the reviewed, non-duplicate changes onto a fresh branch.

## Reconciled behavior

- The Free monthly search quota is consumed server-side before cached results are returned.
- Cached results do not consume provider units; external provider work uses the shared atomic budget and the 70/30 allocation.
- No pool borrowing is introduced. Premium's monthly search count remains unlimited, subject to the existing external-provider ceiling.
- Single-device session enforcement and Gemini remain disabled. Stripe live remains disabled.
- Database migrations remain source-only pending the approved Supabase reconciliation procedure. This pull request must not be used to bypass that gate.

## Deployment and validation

Repository workflows on this branch run source checks, isolated tests, Deno checks, and disposable PostgreSQL fixtures. The reviewed workflow files contain no Supabase CLI deployment, migration push, Edge Function deploy, production credential, or hosting deployment step. Supabase's native GitHub integration was reported disconnected. External hosting or organization-level automation outside this repository was not inspectable here; confirm it independently before any future merge to `main`.

For a future quota-guard rollout, preserve compatibility in two database phases:

1. Apply `20261211130000_route_company_search_cache_through_server.sql` first. It adds the service-only cache RPC and deliberately leaves the old client grants in place.
2. Deploy the updated `app-services` Edge Function, then publish the updated web app. Verify cache reads use `app-services` and count against the user's quota; verify provider searches still call the provider only after the global budget and user quota checks pass.
3. Apply `20261212140000_revoke_direct_company_search_cache_reads.sql` only after the new route is live. It removes client access to the three old cache-read RPCs and closes the bypass.
4. Confirm the three old RPCs reject `authenticated`, the new RPC rejects client roles and accepts only `service_role`, and repeat the quota/ownership checks in production read-only mode.

Do not deploy the revoke phase before the new client and Edge Function are available: older clients would lose cache search. Do not deploy the new Edge Function before the additive phase: its service-only cache RPC would not yet exist. Use a staged Supabase branch and a controlled production window; neither migration has been applied by this preparation.

The PR is intentionally a draft. No merge or production migration is authorized by this document.
