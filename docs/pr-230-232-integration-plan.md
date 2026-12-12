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

## Production migration reconciliation and release gates

The production migration ledger was checked read-only. It currently ends at `20261206205353`; it does not contain the new PR migrations listed above or the following older migrations that are relevant to the broader release:

- `20261129220000_align_premium_cv_template_policy_with_editor.sql` (Premium CV RLS) and `20261205133000_allow_service_role_company_cache_rpcs.sql` (server cache writers) were previously declined by Supabase.
- `20261206232000_reconcile_premium_cv_template_policy.sql` is also absent and effectively duplicates the earlier Premium CV policy change. Do not apply both versions without an explicit reconciliation decision.
- `20261205003000_restrict_company_cache_writers.sql` is absent from the ledger. The live writer ACL is service-role-only, but the live function body still rejects calls without `auth.uid()`, so service-role cache writes are not repaired by the ACL alone.
- The PR's `20261207120000_prioritize_premium_api_credit_buckets.sql`, `20261211130000_route_company_search_cache_through_server.sql`, `20261212140000_revoke_direct_company_search_cache_reads.sql`, and `20261207090000_gemini_shared_budget_guard.sql` are also absent.

The live schema already has the cache tables, columns, and `normalize_company_search_key(text,text,integer)` helper used by the cache route migration. It has `reserve_provider_credit_usage` and the credit-usage/rate tables, but not `provider_api_credit_available(uuid)` or `get_company_search_cache_for_service(text)`. The deployed `app-services` version 47 therefore cannot run the PR's new flow until its database prerequisites exist. The production quota RPC `consume_my_company_search()` already enforces three Free searches, active Premium exemption, expired Premium fallback, and per-user ownership; the new Edge Function must keep calling it before returning cache hits.

The PR's current deployment plan describes the two cache phases but does not itself reconcile the previously declined CV and cache-writer migrations or the production ledger gaps. A generic `supabase db push` is unsafe until Supabase Support provides an approved reconciliation path: it could encounter the older pending/declined migrations before the reviewed PR migrations. Do not retry a declined migration, repair the migration ledger, or bypass the refusal. Obtain written support guidance on the exact migration history and the single CV migration version to use first.

### Controlled deployment sequence

Every step below is a stop point. Continue only after its checks pass and the authorized project owner records the result.

1. **Resolve the migration ledger with Supabase Support.** Confirm which historical scripts were applied or declined, how to reconcile the ledger without reapplying unsafe DDL, and whether `20261129220000` or `20261206232000` is the canonical CV policy migration. Stop if support has not supplied an explicit, project-specific procedure. No production SQL is run in this step.
2. **Prepare the release boundary.** The owner approves the Premium CV policy fix, cache-writer fix, and API budget behavior as separate changes. In particular, approve the 70/30 split (Premium 70, Free plus refresh 30, no borrowing) and ensure the UI/product wording accurately describes the external-provider ceiling; cached searches can still be quota-counted without provider credits. Keep Gemini guard, session/device enforcement, Stripe, and unrelated migrations out of this quota release.
3. **Stage and inspect additive database changes.** On a disposable/staging Supabase project with the reconciled migration history, apply only the approved prerequisite fixes and additive PR migrations. Required order: resolve the cache-writer function body/ACL; apply `20261207120000_prioritize_premium_api_credit_buckets.sql`; then apply `20261211130000_route_company_search_cache_through_server.sql`. The CV RLS migration is independent and should be a separately approved release. Do not apply the revoke migration yet. Stop on any unexpected row count, policy, function signature, grant, or migration-ledger difference.
4. **Validate staged database behavior.** Confirm service role can use the new cache reader/writer and `authenticated`/`anon` cannot; confirm the old three cache readers remain available during this compatibility phase; inspect `consume_my_company_search()` grants and ownership boundaries; verify credit reservations enforce the accepted 70/30 allocation and remain atomic. Use only disposable test data and non-billable fixtures. Stop on any cross-user result or quota/budget mismatch.
5. **Deploy Edge Function, then site.** Deploy the matching `app-services` code only after both required RPCs (`provider_api_credit_available` and `get_company_search_cache_for_service`) are present and validated. Then publish the matching site code. Check cache-hit and cache-miss searches, Free searches 1–3 and rejection at 4, active/expired Premium behavior, and ensure the provider is called only after quota and budget reservation succeed. Confirm legacy site versions still work before revoking their RPCs. Stop and roll back app/Edge code if legitimate search or ownership checks fail.
6. **Close the bypass last.** Only after the new Edge and site are healthy and old-client usage has been assessed, apply `20261212140000_revoke_direct_company_search_cache_reads.sql`. Verify all three legacy RPCs reject `authenticated`, the service-only reader still works, and legitimate searches still consume quota. Stop if any supported client still depends on the legacy RPCs.
7. **Production canary and closeout.** In an owner-approved window, repeat read-only grant/function checks and a small set of authorized, non-paid checks. Monitor Edge errors, search quota denials, provider-credit reservations, and cache-write errors. Do not invoke provider-backed searches unless the owner has explicitly approved the resulting provider usage. Record migration versions, deployment versions, observations, and rollback decision.

### Rollback boundaries

- Before step 6, the app and Edge Function can be rolled back to the prior compatible versions while old cache-read grants remain. Leave additive database objects in place; they are backward-compatible and dropping them could make recovery harder.
- After step 6, reverting to an old site/Edge version is incompatible. Recovery should deploy a corrected new-route build. A temporary grant restoration would reopen the quota bypass and requires explicit security-owner approval, a short expiry, and monitoring; it is not the default rollback.
- The 70/30 migration changes allocation behavior. Roll it back only with a reviewed forward SQL change that preserves reservation history and the `budget_bucket` data; do not drop the column or delete usage records.
- The Premium CV policy migration can be rolled back by restoring the prior restrictive policies, which blocks saving the current Premium templates but does not delete CV data. It is independent of the cache/quota rollout.
- Stop immediately for any cross-user data, quota bypass, unauthorized function execution, unexpected provider call, or production error spike. Preserve logs and use a reviewed forward fix; do not edit migration history to force progress.

### Human actions still required

- Supabase Support must provide the project-specific reconciliation instructions for the previously declined migrations and ledger gaps.
- The Supabase project owner/operator must approve the release window, backup/recovery point, staged evidence, and each production stop point; this preparation has no authorization to execute those operations.
- The product/security owner must approve the 70/30 provider-credit ceiling and any user-facing limit wording. A separately authorized review is needed for the independent Premium CV policy change.
- A reviewer must approve the draft PR before any later merge. No user intervention is needed to complete this preparation; the deployment itself remains blocked by the support response and owner approvals above.

The PR is intentionally a draft. No merge or production migration is authorized by this document.
