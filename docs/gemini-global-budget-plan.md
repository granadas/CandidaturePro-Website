# Gemini usage inventory and spend guard implementation

Snapshot: 7 December 2026. A source-only guard and isolated tests are prepared in PR #230. They do not change billing, the CHF 14.99 Premium offer, provider limits, production schema, or production behavior. No Gemini request was sent and no production deployment occurred. The selected CHF budget is preconfigured in the candidate migration, while both database and Edge Function switches remain off.

## Production endpoints found

All five active Edge Functions call the Gemini Developer API using `gemini-3.6-flash`. The deployed implementations were inspected read-only and recovered into this PR so code review can cover the shared guard before any coordinated deployment.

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

## Guard implementation (source only; not deployed)

### Selected configuration

- Global monthly ceiling: **CHF 10**, represented as **USD 8.50** with a deliberately conservative fixed conversion of USD 0.85/CHF (about 27% below the SNB-reported 4 December 2026 spot equivalent of USD 1.171/CHF). This factor is stored so an administrator can revise it explicitly; it is not a live exchange feed.
- Premium monthly per-user ceiling: **CHF 1**, represented as **USD 0.85** on the same conversion. Free-tier Gemini spending is zero.
- The threshold is 80% committed (20% remaining). New calls are blocked at the global or per-user ceiling. A measured overrun disables the shared DB switch and records an admin alert.
- Gemini 3.6 Flash prices use the higher published Standard rates effective 1 January 2027: USD 1.50/million input and USD 7.50/million output tokens. Rates remain zero until an administrator configures the correct paid tier; this prevents accidental activation.
- Both `GEMINI_AI_ENABLED` and the database `enabled` switch must be on. The migration defaults to `enabled=false`.

UTF-8 request-body and output caps are per endpoint (plus a 30,000-byte database maximum):

| Function | Input cap | Output cap |
| --- | ---: | ---: |
| `generate-motivation-letter` | 24,000 bytes | 1,200 tokens |
| `generate-interview-prep` | 30,000 bytes | 1,800 tokens, retained for structured preparation |
| `gemini-smart-reply` | 18,000 bytes | 600 tokens |
| `generate-application-reply` | 24,000 bytes | 900 tokens |
| `smart-reply` | 20,000 bytes | 1,200 tokens |

Oversized prompts receive HTTP 413 before reservation or provider dispatch. Local company-search data is not affected.

A safe implementation needs one server-side ledger shared by all five functions and all production instances.

1. The candidate migration stores the chosen CHF 10 ceiling converted at the conservative 0.85 USD/CHF factor. Do not infer this monetary budget from the unrelated 100 search-unit cap.
2. Before each provider request, reserve estimated maximum cost in one transaction using a shared advisory lock. Reject before contacting Gemini if the reservation would cross the global or per-user limit.
3. Bound both input size and `maxOutputTokens` on every endpoint. Estimate reservation from maximum billable input/output and the current published price schedule, including reasoning output where applicable. After the response, settle to observed usage metadata and release unused reservation. If usage metadata is absent, retain the conservative reservation.
4. One `GEMINI_AI_ENABLED=false` environment gate and a database kill switch reject requests before provider dispatch. Five function sources now use the shared wrapper. The admin RPC path is source-only and requires the existing admin identity.
5. At 20% of the configured budget remaining, the database inserts one deduplicated threshold alert per month. The app admin page surfaces its state; no email is sent.
6. Plan-specific monthly monetary limits are reserved atomically alongside the global ceiling.
7. All five function sources are now versioned together. They have not been deployed; rollout must be coordinated after the database reconciliation is authorized.
8. The migration and SQL tests are candidates for an isolated PostgreSQL database only. Do not retry a refused production migration or broaden client roles.

## Test plan, mock provider only

The local simulated suite covers five-function integration, fail-closed defaults, caps, reservation accounting, expiry/error charging, idempotency, threshold-alert deduplication and emergency disable. The SQL integration suite is wired to the isolated GitHub Actions PostgreSQL workflow; it must pass there before rollout. No provider call is part of either suite.

Remaining isolated test cases:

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

The code can be tested with synthetic prices and budgets; production activation still depends on confirmed provider pricing, Swiss billing status, and Supabase's approved reconciliation route.

## Switzerland and data terms

Google's Gemini API Additional Terms state that API clients made available to users in Switzerland may use only Paid Services. The terms define Gemini API use as a Paid Service when the associated Google Cloud project has active billing. The billing association for the production project could not be verified with the connected read-only access. Confirm it in Google Cloud before making the Swiss-facing feature available; do not change billing as part of this work. Google states Paid Services prompts/responses are not used to improve its products and are handled under its data-processing terms, subject to limited retention for safety/legal needs.

Sources:
- [Gemini Developer API pricing](https://ai.google.dev/gemini-api/docs/pricing)
- [Gemini API Additional Terms](https://ai.google.dev/gemini-api/terms)
- [Swiss National Bank exchange rates](https://www.snb.ch/en/srv/current_interest_exchange_rates)

## Remaining blockers

- Confirmation that the production Gemini Cloud project is associated with active billing (required for Swiss users).
- An administrator must configure the applicable paid-tier Gemini prices before activation; no billing was changed.
- Supabase-approved reconciliation before the atomic database ledger or any related production SQL can be deployed.
- The updated SQL/type/browser CI must pass before rollout. No function is enabled until the DB guard is deployed and the owner explicitly activates it.
