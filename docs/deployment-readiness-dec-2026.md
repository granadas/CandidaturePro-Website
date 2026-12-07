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
