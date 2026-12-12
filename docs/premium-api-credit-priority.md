# Atomic Premium priority for the 100-unit API budget

Candidate allocation selected by the owner: 70 Premium units and 30 units shared by Free users and automatic refreshes. The overall 100-unit ceiling is unchanged. This design is source-only until Supabase approves the migration path.

## Allocation rule

Use the existing shared PostgreSQL transaction lock for all paid provider requests and refresh jobs. Premium provider calls can reserve only from the Premium bucket, capped at 70. Free provider calls and automatic refreshes share the other bucket, capped together at 30. All reservations also check the unchanged global ceiling of 100 under the same lock.

There is no borrowing in either direction. A filled pool blocks that category even if units in the other bucket remain unused. Free users and refresh jobs can never spend Premium's 70 units. Existing usage rows default to the shared bucket conservatively, so a migration cannot restore already-spent capacity.

The app first checks local and reusable company data without consuming external API units. It then offers an explicit external completion; if the applicable pool is exhausted, it leaves local results visible and explains that external results can be refreshed after the monthly reset. Local search remains unlimited and independent of these buckets.

## Isolated test cases

- Concurrent requests across Premium, Free, and automatic jobs never reserve more than 100 units.
- Free and automatic requests cannot consume the configured protected reserve.
- Premium can consume the protected reserve and remaining shared capacity.
- Automatic refresh units and Free requests contend for the same 30-unit bucket.
- Concurrent calls cannot reserve more than either bucket or the total 100-unit limit.
- An exhausted pool returns a limit response while the local-data path remains available.
- New calendar months begin with fresh bucket counts; prior-month rows stay historical and do not consume the new month's allowance.
- Rejected requests do not call the mocked provider.

The SQL implementation and concurrency tests are included in PR #230. It has not been applied in production. A future allocation change would need a new explicit decision and authorized migration.
