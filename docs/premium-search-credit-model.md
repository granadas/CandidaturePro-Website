# Premium search cost and cache plan

Snapshot date: 7 December 2026. This is an engineering and contribution estimate, not a change to the CHF 14.99 price, the 100-credit monthly ceiling, quotas, or commercial terms. No provider API was called to produce this estimate.

## Proposed behavior

1. **Search local data first.** Query the curated company directory and shared search cache before any external provider. Cache hits remain available without consuming the shared API budget. This is already the first path in `searchCompanies()`.
2. **Reuse results across users.** Keep cache writes server-only and idempotent. Do not grant cache-writer RPC access to `anon` or `authenticated`. The current production writer rejects the server context because it assumes `auth.uid()` is non-null; the corrected service-role-only function is in the existing pending SQL work and must wait for Supabase's approved reconciliation procedure.
3. **Coalesce identical cache misses.** Once the approved server-side cache write path exists, add a short-lived claim/lease keyed by normalized sector, city and radius. One request fetches; concurrent requests wait briefly and read its result. Expired claims can be reclaimed. Do not use a process-local promise as the only deduplication mechanism because separate Edge Function instances do not share memory.
4. **Refresh progressively.** Run bounded refresh batches only against remaining credits, prioritizing frequently requested and oldest records. Each successful refresh updates the shared `refreshed_at`; update failures leave the prior record intact. The global 100-credit reservation remains the final hard stop and is not changed here.
5. **At the external ceiling, keep local search available.** The interface retains any local results and explains that external completion is paused. If the local database has no matches, state that clearly; do not imply that new external discovery succeeded.
6. **Show freshness per result.** Show recent/needs-refresh labels from `is_fresh` and `refreshed_at`. If no timestamp is returned, say freshness is unknown. Newly fetched but not persisted provider results are labeled as just retrieved from an external source, not as durable cache entries.

## Current implementation findings

- The browser already queries the shared cache and reusable local results before making an external company search.
- The existing reusable-search RPC exposes `refreshed_at` and `is_fresh`, but result cards do not currently display them.
- The explicit “complete by Internet” action leaves local rows in place when the request fails, but its message is generic.
- Cache writes are not durable while the service-role RPC correction is blocked. Do not substitute broader client grants or a process-local cache.
- A local database search can run without external credits. “Unlimited searches” therefore means unlimited searches over locally available data; the current 100-credit project-wide limit still bounds external discovery/refresh, and cannot guarantee a fresh external lookup for every user.

## Credit semantics and supplier limits

The application's 100-unit counter is a project-wide **request reservation budget**, not a direct currency amount and not the same as supplier credits:

- A normal fresh company lookup reserves one unit for Geoapify geocoding and one for Places. Geoapify's official Free tier currently advertises 3,000 provider credits/day. Its pricing details say geocoding costs 1 provider credit and Places costs 1 credit up to 20 results, plus one per additional 20 results. The application currently reserves 1 internal unit per API request, so its counter is not a precise mirror of Geoapify's result-dependent credits.
- A logistics lookup can issue up to four additional Serper searches (three Places requests and one web request). Each successful Serper query uses one supplier credit and one internal reservation.
- The repository does not call Gemini from `app-services`; any separately enabled AI services must be budgeted independently unless their metering is brought into the same server-side ledger.
- Serper's official Starter package is currently $50 for 50,000 queries ($1/1,000), excluding tax. At the repository's 100-unit monthly ceiling, the theoretical Serper-only ceiling is $0.10. Converted at the SNB's published USD/CHF rate of 0.8540 on 4 December 2026, this is approximately CHF 0.0854. This assumes every one of the 100 internal units is a Serper query; actual units also include Geoapify and job refreshes.
- Geoapify Free can be used commercially within its daily quota/feature/rate limits and with required attribution. Do not buy a paid Geoapify tier for this plan.

## Contribution model for Premium

Assumptions: every subscriber pays CHF 14.99 once monthly; all use a Swiss card; no refunds, chargebacks, FX, VAT, taxes, hosting, support, or other fixed costs. Stripe's published Swiss-card processing price is 2.9% + CHF 0.30. Stripe Billing pay-as-you-go is 0.7% of Billing volume. The shared Serper ceiling is counted once for the whole service, not once per subscriber.

| Premium subscribers | Gross monthly revenue | Card processing | Stripe Billing | After Stripe fees | After max shared Serper budget |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | CHF 14.99 | CHF 0.73 | CHF 0.10 | CHF 14.15 | CHF 14.06 |
| 10 | CHF 149.90 | CHF 7.35 | CHF 1.05 | CHF 141.50 | CHF 141.42 |
| 50 | CHF 749.50 | CHF 36.74 | CHF 5.25 | CHF 707.52 | CHF 707.43 |
| 100 | CHF 1,499.00 | CHF 73.47 | CHF 10.49 | CHF 1,415.04 | CHF 1,414.95 |

These figures are contribution after the stated Stripe and maximum Serper assumptions, **not net profit**. They exclude every other operating expense and depend on the current provider plans/rates. International card fees are higher; payment-card mix changes the result. Provider-credit pressure per Premium subscriber is 100, 10, 2 and 1 internal units respectively at these cohort sizes, before free users and scheduled offer refreshes. The shared cache/local database therefore carries most of the unlimited-search experience.

## Rollout and stop conditions

- No production SQL, migration, table permission, RLS policy, or migration history is changed by the UI change in the companion PR.
- Do not deploy the pending cache writer or deduplication lease until Supabase gives an approved reconciliation path for the blocked migration sequence.
- Stop external calls when the 100-unit counter says no budget remains; serve local records and show their freshness. Never bypass the reservation RPC.
- Do not claim that every cache miss is guaranteed a fresh provider result under a fixed project-wide ceiling.

## Official pricing sources

- [Serper pricing](https://serper.dev/)
- [Geoapify pricing](https://www.geoapify.com/pricing/)
- [Geoapify pricing details](https://www.geoapify.com/pricing-details/)
- [Swiss National Bank exchange rates](https://www.snb.ch/en/srv/current_interest_exchange_rates)
- [Stripe Switzerland processing pricing](https://stripe.com/en-ch/pricing)
- [Stripe Billing Switzerland pricing](https://stripe.com/en-ch/billing/pricing)
