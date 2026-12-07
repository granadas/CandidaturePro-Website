# Premium search cost and cache plan

Snapshot date: 7 December 2026. This is an engineering and contribution estimate, not a change to the CHF 14.99 price, the 100-credit monthly ceiling, quotas, or commercial terms. No provider API was called to produce this estimate.

## Proposed behavior

1. **Search local data first.** Query the curated company directory and shared search cache before any external provider. Cache hits remain available without consuming the shared API budget. This is already the first path in `searchCompanies()`.
2. **Reuse results across users.** Keep cache writes server-only and idempotent. Do not grant cache-writer RPC access to `anon` or `authenticated`. The current production writer rejects the server context because it assumes `auth.uid()` is non-null; the corrected service-role-only function is in the existing pending SQL work and must wait for Supabase's approved reconciliation procedure.
3. **Coalesce identical cache misses.** Once the approved server-side cache write path exists, add a short-lived claim/lease keyed by normalized sector, city and radius. One request fetches; concurrent requests wait briefly and read its result. Expired claims can be reclaimed. Do not use a process-local promise as the only deduplication mechanism because separate Edge Function instances do not share memory.
4. **Refresh progressively.** Run bounded refresh batches only against remaining credits, prioritizing frequently requested and oldest records. Each successful refresh updates the shared `refreshed_at`; update failures leave the prior record intact. The global 100-credit reservation remains the final hard stop and is not changed here.
5. **At the external ceiling, keep local search available.** The interface retains any local results and explains that external completion is paused. If the local database has no matches, state that clearly; do not imply that new external discovery succeeded.
6. **Show freshness per result.** Show recent/needs-refresh labels from `is_fresh` and `refreshed_at`. If no timestamp is returned, say freshness is unknown. Newly fetched but not persisted provider results are labeled as just retrieved from an external source, not as durable cache entries.

## Current implementation and production findings

- The browser checks the shared company-search cache, geocoded local results, and reusable local results before calling an external provider.
- PR #223 displays result freshness and explains that local results remain available when the external limit is reached. PR #224 adds the required Geoapify and OpenStreetMap attribution in the search interface. CI passed on both PRs.
- A read-only production check on 7 December 2026 found 847 directory rows and 1,483 shared cache rows. The 73 logged search events in the preceding 90 days included 65 (89.0%) whose exact normalized sector/city cache key matched a result at an assumed 30 km radius. Only 10 of 15 distinct sector/city combinations matched. The event table does not record radius, and event logging is not a complete denominator for failed/unrecorded attempts; this is an observed cache-hit proxy, not a general service-level guarantee.
- Durable server-side cache writes remain blocked pending an approved Supabase reconciliation procedure. Do not broaden client permissions or replace the shared cache with process-local memory.
- The public app HTML checked on 7 December 2026 did not contain the PR #224 attribution or the PR #223 updated search wording. The changes are merged in GitHub but their public deployment is not confirmed.

## Credit semantics and supplier limits

The application's 100-unit counter is a project-wide **request reservation budget**, not a direct currency amount and not the same as supplier credits:

- A normal fresh company lookup reserves one unit for Geoapify geocoding and one for Places. Geoapify's official Free tier currently advertises 3,000 provider credits/day. Its pricing details say geocoding costs 1 provider credit and Places costs 1 credit up to 20 results, plus one per additional 20 results. The application currently reserves 1 internal unit per API request, so its counter is not a precise mirror of Geoapify's result-dependent credits.
- A logistics lookup can issue up to four additional Serper searches (three Places requests and one web request). Each successful Serper query uses one supplier credit and one internal reservation.
- The production project has separate active Gemini Edge Functions. The 100-unit company-search/job-refresh ledger does not meter Gemini calls. In the deployed code reviewed on 7 December 2026, `gemini-smart-reply` checks 0 monthly Free calls and 100 monthly Premium calls, but reads the counter before generation and writes it afterward, so simultaneous calls can race past that per-user limit. `generate-motivation-letter`, `generate-interview-prep`, `generate-application-reply`, and `smart-reply` have no equivalent monthly usage ledger or shared hard-cost ceiling in their function code. Gemini cost exposure therefore needs its own budget and concurrency-safe limits; no prompt was sent during this review.
- Serper's official Starter package is currently $50 for 50,000 queries ($1/1,000), excluding tax. At the repository's 100-unit monthly ceiling, the theoretical Serper-only ceiling is $0.10. Converted at the SNB's published USD/CHF rate of 0.8540 on 4 December 2026, this is approximately CHF 0.0854. This assumes every one of the 100 internal units is a Serper query; actual units also include Geoapify and job refreshes.
- Geoapify Free can be used commercially within its daily quota/feature/rate limits and with required attribution. Do not buy a paid Geoapify tier for this plan.

## Atomic ceiling, allocation, and usage scenarios

The current production reservation functions for provider searches and automatic job refreshes both acquire the same transaction-scoped PostgreSQL advisory lock (`18374686473`). Each checks the sum of provider reservations and job-refresh units and refuses the reservation if the resulting total would exceed 100. The Edge Functions reserve before dispatching each paid provider request; the job-refresh loop uses its own reservation RPC under that same lock. The preliminary global-availability check is only an early rejection; the locked reservation is the authoritative concurrency guard.

This establishes a serialized hard ceiling for requests routed through these reservation functions. Historical ledgers still show that the previous operating model exceeded the combined threshold: September 2026 recorded 51 provider units plus 100 refresh units (151 total), and November recorded 65 plus 38 (103 total). These are historical overruns; the current shared-lock implementation cross-checks both ledgers. December usage was zero at the time of the read-only check.

There is no protected Premium reserve or separate free-user/background-refresh allocation today. Free users each have a per-account search limit, but the aggregate number of free accounts is not bounded by that rule. Automatic refreshes also draw from the same 100-unit ceiling. Therefore, the ceiling is concurrency-safe but does not guarantee that a Premium request can obtain an external unit after other traffic has consumed the budget. A strict tier-aware reserve requires an atomic database-side policy change; do not simulate one with a racy Edge Function pre-check or apply a blocked production migration.

Illustration for fresh, non-cached company searches, using the usual two internal reservations per search (one geocoding, one Places request). Each cell is `demanded units / maximum share of demand within the 100-unit cap`. This excludes cache hits; logistics can require up to four additional Serper requests per search.

| Premium subscribers | 1 search each | 5 searches each | 10 searches each |
| ---: | ---: | ---: | ---: |
| 1 | 2 / 100% | 10 / 100% | 20 / 100% |
| 10 | 20 / 100% | 100 / 100% | 200 / 50% |
| 50 | 100 / 100% | 500 / 20% | 1,000 / 10% |
| 100 | 200 / 50% | 1,000 / 10% | 2,000 / 5% |

If the observed 89% cache-hit proxy persisted, 1,000 searches would imply about 110 external misses; at two units each, 220 units would be required, so at most 45.5% of those misses fit under the cap. That illustrative mix would yield roughly 935/1,000 requests answered from cache or external calls, but the historical proxy is too small and incomplete to promise this rate.

A safe future allocation to evaluate after Supabase approves reconciliation is: keep the hard cap at 100; prioritize Premium external requests over Free external discovery; cap background refreshes to a small explicit share (proposed starting point 10 units/month); let free external discovery use only unreserved remaining units; and allow unused reserves to be borrowed near month end through the same atomic ledger. Tune those shares from measured demand, not by changing the current cap or advertised plan.

## Provider commercial and storage conditions

- **Geoapify:** its [terms](https://www.geoapify.com/terms-and-conditions/) and [pricing FAQ](https://www.geoapify.com/pricing/) permit commercial Free-tier use within applicable daily quotas, rate limits, and feature limits. The terms require OpenStreetMap attribution for use of its services and Geoapify attribution on the Free plan. Its [official product information](https://www.geoapify.com/products-and-services/) says results may be cached, stored, and redistributed under its terms. The UI attribution is now in PR #224, but public deployment has not been confirmed.
- **Serper:** its [Terms of Service](https://serper.dev/terms) describe API data as potentially containing third-party content. They prohibit misrepresenting source or removing attribution/legal notices, and say third-party material may require a separate license or other legal basis. The public terms do not provide an unambiguous blanket permission for persistent cross-user caching and redistribution of returned SERP content. Until written clarification, keep Serper results transient, retain their source links/notices, and do not make the SERP payload a durable shared cache.
- **Gemini API:** the [Additional Terms](https://ai.google.dev/gemini-api/terms) say API Clients made available to users in Switzerland must use Paid Services; Gemini API requests are categorized as Paid Services only when the associated Cloud project has active billing. The project’s billing association was not verifiable through current connected tools. For Paid Services, Google says prompts and responses are not used to improve products and are processed under its data-processing addendum, with limited retention for safety/legal purposes. Geoapify/Serper’s 100-unit ceiling does not cover these calls. Before relying on Gemini in the Swiss service, confirm the billing-linked project and put every active Gemini endpoint under a server-side, atomic budget; exact costs depend on each prompt/response token volume and model. No Gemini API calls were made.

## Tests to run after approved Supabase reconciliation

Use only the disposable PostgreSQL fixture and mocked provider calls; never contact paid API endpoints.

1. **Concurrent global-cap boundary:** seed combined usage at 99, launch many parallel provider and refresh reservation calls, assert exactly one 1-unit reservation succeeds and the combined ledger ends at 100. Repeat from 95 with mixed 1-, 2-, and 6-unit requests; assert every accepted reservation keeps the total at or below 100. Verify rejected calls dispatch zero mocked provider requests.
2. **Premium/free/refresh priority:** once a tier-aware rule is approved, saturate the background and Free allocations, then assert a Premium request can still reserve from its protected pool. Assert unused-pool borrowing follows the approved policy and remains under the same lock.
3. **Shared cache and single-flight:** from two independent Edge Function instances, issue identical normalized sector/city/radius misses; assert one mocked provider fetch, one durable cache write, and identical results to both callers. Check case/whitespace normalization, retries, expiration/reclaim of a stale lease, and behavior when the writer fails.
4. **Permission and idempotency regression:** assert `anon` and `authenticated` cannot invoke the writer/lease RPC, `service_role` can, duplicate writes do not duplicate entries, and the existing record survives a failed refresh.
5. **Local fallback and freshness:** mock a full global budget and assert cached results return with freshness metadata, while an uncached query returns a clear no-local-result message without any provider request.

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


## Follow-up verification — deployment and Serper provenance (7 December 2026)

- PR #227 was merged to `main` as `728ad8ddd06d2a9af9c6800e4501af57575e3086`. Its four CI checks passed. A direct public page check confirmed the app shell now references `app.js?v=20261207-company-search-freshness`; this resolves the stale-browser-cache issue identified earlier. The GitHub Pages workflows for PR #223 and #224 also completed successfully, with build artifacts and deployment jobs. The earlier statement above that public deployment was unconfirmed is superseded by this follow-up.
- Source inspection of `supabase/functions/app-services/index.ts` confirms a provenance issue: the Geoapify results are accumulated first, then Serper Places and Serper Web candidates are added to the same `companies` array, and the entire array is passed to `remember_geocoded_company_search`. Therefore current code can persist Serper-derived records in the shared company cache. The Serper public terms do not clearly grant that persistent cross-user reuse right.
- Safe remediation requires tagging every candidate with its provenance. Keep Serper-returned SERP content transient and user-scoped unless Serper grants explicit storage/reuse rights. Permit shared caching only for Geoapify results within Geoapify's terms, or for facts independently fetched and checked on the company's official website, with the official source URL, checked timestamp, and individual field provenance recorded. Do not treat a Serper result as first-party verified merely because it contains a company website link.
- The current production shared-cache write path and its persistence behavior remain subject to the pending Supabase reconciliation. Do not alter the production RPC or permissions before Supabase approves the procedure. The code-level provenance split and mocked tests should be included in the same reviewed fix after that path is authorized.
- Planned isolated tests: inject mixed Geoapify/Serper candidates and assert only permitted provenance classes reach shared persistence; assert SERP snippets/URLs/metadata remain transient; assert independently fetched official-site facts include source URL and verification time; assert a cache hit never upgrades an unverified value to verified; assert retries and concurrent writes preserve provenance and idempotency.
