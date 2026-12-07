# Atomic Premium priority for the 100-unit API budget

Preparation only: no production change and no change to the existing global ceiling of 100 units.

## Allocation rule

Use one transactional reservation ledger for all credit-consuming API work. Every reservation must acquire the same database lock, check `global_used + request_cost <= 100`, and record an idempotency key before the provider call. Settlement releases unused reserved units; uncertain provider outcomes retain the full reservation until reconciled.

Add a configurable `premium_reserved_units` parameter only after approval. Premium requests may consume the shared pool, including the protected reserve. Free-user requests and automatic refreshes must pass `global_used + request_cost <= 100 - premium_reserved_units`, except when a separately approved policy allows them to borrow currently idle reserve. If borrowing is enabled, borrowed units cannot be treated as guaranteed availability for Premium. Keep unused capacity available for later periods; do not carry it as extra budget across the 100-unit global ceiling.

For safety, the default reserve is unset/zero and lower-priority borrowing is disabled until an owner selects both values. This does not promise guaranteed Premium capacity until an actual reserve is selected and enforced by an authorized atomic database change.

## Isolated test cases

- Concurrent requests across Premium, Free, and automatic jobs never reserve more than 100 units.
- Free and automatic requests cannot consume the configured protected reserve.
- Premium can consume the protected reserve and remaining shared capacity.
- A reservation cannot be counted twice after retry; settlement and expiry are idempotent.
- Unused reservations return to the available pool only after a confirmed provider outcome; uncertain outcomes remain charged conservatively.
- Rejected requests do not call the mocked provider.
- With borrowing disabled, an idle Premium reserve remains unavailable to lower-priority callers.
- With borrowing enabled, tests explicitly demonstrate that Premium availability is not guaranteed after borrowing.

## Decision needed

Choose the number of the 100 existing units to reserve for Premium and whether idle reserved units may be borrowed by Free users or automatic refreshes. Until then, preserve current behavior and do not claim a guaranteed Premium share.
