# Gemini usage inventory and spend guard proposal

Snapshot: 7 December 2026. This is a planning document only. It does not change billing, the CHF 14.99 Premium offer, provider limits, Supabase schema, or production behavior. No Gemini request was sent.

## Production endpoints found

All five active Edge Functions call the Gemini Developer API using `gemini-3.6-flash`. Their deployed implementations were inspected read-only. These deployed sources are not present in the repository's `supabase/functions` tree, so source control and production are not currently a complete reproducible record.

| Edge Function | Use | Existing guard found | Risk |
| --- | --- | --- | --- |
| `generate-motivation-letter` | Draft a motivation letter | Checks Premium server-side; output cap 1,200 | No shared monthly usage or cost ledger |
| `generate-interview-prep` | Interview preparation | JWT verification; output cap 1,800 | No shared monthly usage or cost ledger |
| `gemini-smart-reply` | Suggested reply | Free limit 0; Premium 100/month; output cap 600 | Read-before-call/write-after-call counter can race; not a global cost ceiling |
| `generate-application-reply` | Draft an application response | Output cap 900 | No shared monthly usage or cost ledger |
| `smart-reply` | Smart reply | Authenticated request | No usage ledger and no output-token cap |

Current function code does not record Gemini `usageMetadata`, and the company-search/job-refresh 100-unit reservation ledger does not include Gemini. Request sizes are not uniformly capped. As a result, a complete spend ceiling or strict worst-case forecast cannot be asserted from current production telemetry.

## Illustrative cost scenarios

Google's published Gemini 3.6 Flash Standard pricing states $1.50 per million input tokens and $7.50 per million output tokens starting 1 January 2027. These projections use a deliberately explicit example of 2,000 input tokens and 1,200 output tokens per request, giving $0.012 per request. The model is an assumption, not a measured average or maximum. It excludes retries, safety/grounding charges, taxes, and token volume above the assumption.

| Premium subscribers | Light: 1 request/member/month | Regular: 5 requests/member/month | Heavy: 20 requests/member/month |
| ---: | ---: | ---: | ---: |
| 1 | $0.012 | $0.060 | $0.240 |
| 10 | $0.120 | $0.600 | $2.400 |
| 50 | $0.600 | $3.000 | $12.000 |
| 100 | $1.200 | $6.000 | $24.000 |

The estimate shows variable cost under one input/output profile only. It is not a contractual budget or a hard cap. Actual cost requires input and output usage reporting per request, including any billed reasoning tokens.

## Required guard design (not deployed)

A safe implementation needs one server-side ledger shared by all five functions and all production instances.

1. A global monthly monetary budget must be explicitly approved and configured before enforcement can be meaningful. No amount is chosen here. Do not infer it from the unrelated 100 search-unit cap.
2. Before each provider request, atomically reserve its worst-case cost from a single monthly ledger. A database transaction/row lock or equivalent atomic compare-and-set must serialize concurrent requests. Reject before contacting Gemini if the reservation would cross the limit.
3. Bound both input size and `maxOutputTokens` on every endpoint. Estimate reservation from maximum billable input/output and the current published price schedule, including reasoning output where applicable. After the response, settle to observed usage metadata and release unused reservation. If usage metadata is absent, retain the conservative reservation.
4. Use one shared kill switch, `GEMINI_AI_ENABLED=false`, read before reservation and before dispatch. When off, return a clear unavailable response and make zero provider requests. The switch must be wired into all five functions and have a tested admin-only operational path; it must not rely on per-instance cached state.
5. At 20% of the approved budget remaining (80% consumed), emit one deduplicated admin alert for that budget period. Alert delivery must be observable and retry-safe. Do not send test or production emails as part of implementation; use the existing in-app/admin alert channel if available.
6. Enforce plan-specific request limits atomically as an additional fairness control, not as a replacement for the global monetary ceiling.
7. Put all five deployed function sources under version control and deploy the reviewed commit as one coordinated rollout. Until then, a partial deploy could leave an unmetered endpoint active.
8. The schema/RPC portion must run only in an isolated PostgreSQL fixture until Supabase approves a production reconciliation path. Do not retry a refused production migration or broaden client roles.

## Test plan, mock provider only

These cases are prepared for an isolated PostgreSQL/Edge Function harness and have not been represented as already run:

- Start with budget remaining at one request's reservation and launch many concurrent requests across all five endpoints. Assert accepted reservations never make total reserved/settled cost exceed the configured cap.
- Assert calls that cannot reserve are rejected before the mocked provider is invoked.
- Assert input/output caps are enforced on every endpoint, including `smart-reply`.
- Assert usage settlement releases only the unused portion, handles missing usage metadata conservatively, and is idempotent on retries.
- Assert exactly one 20%-remaining alert is emitted per budget period under concurrency.
- Assert kill switch rejects every endpoint with zero mock provider calls.
- Assert concurrent per-user quota reservations cannot exceed the approved per-user limit.
- Assert Free plan requests remain rejected where current policy says zero; do not change that policy in these tests.
- Assert network/provider errors do not leak reservations indefinitely and retries cannot double-spend.
- Assert no test uses a real Gemini key or calls a paid API.

These tests depend on the approved budget amount and the schema/API design, and should be added to the SQL and function harness before any production deployment.

## Switzerland and data terms

Google's Gemini API Additional Terms state that API clients made available to users in Switzerland may use only Paid Services. The terms define Gemini API use as a Paid Service when the associated Google Cloud project has active billing. The billing association for the production project could not be verified with the connected read-only access. Confirm it in Google Cloud before making the Swiss-facing feature available; do not change billing as part of this work. Google states Paid Services prompts/responses are not used to improve its products and are handled under its data-processing terms, subject to limited retention for safety/legal needs.

Sources:
- [Gemini Developer API pricing](https://ai.google.dev/gemini-api/docs/pricing)
- [Gemini API Additional Terms](https://ai.google.dev/gemini-api/terms)

## Remaining blockers

- An owner-approved monthly Gemini monetary ceiling.
- Confirmation that the production Gemini Cloud project is associated with active billing (required for Swiss users).
- The five deployed Edge Function sources must be brought under version control.
- Supabase-approved reconciliation before the atomic database ledger or any related production SQL can be deployed.
- Mock-only concurrency and kill-switch tests must pass before enabling metered Gemini traffic.
