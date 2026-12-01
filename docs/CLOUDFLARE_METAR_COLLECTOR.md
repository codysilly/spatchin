# SPA-144: Two-minute METAR collection candidate

Owner approved a two-minute METAR acquisition interval and migration of METAR delivery to Cloudflare at zero additional cost. Design for 50 simultaneous users for now. This draft is offline only: it has no Wrangler deployment configuration, cron, route, production entry point, credentials, or frontend integration. The current ten-minute production scheduler remains unchanged.

## Candidate

One scheduled collector uses the existing station-scoped AWC JSON batch URL (130 approved stations) and preserves the current snapshot schema. The collector validates raw observations and observation times, chooses the latest valid observation per station, retains previous valid reports when missing/rejected/older, accepts equal-time corrections, and records retention reasons. A D1 single-row compare-and-set reservation precedes any provider call, limits each two-minute slot to one attempt, rejects late invocations, and protects against late writes. The adapter retains a prior changed snapshot and last-success timestamp. Failed collections leave the published snapshot unchanged. No automatic retries. The HTTP read endpoint never calls AWC or writes storage.

The proposed D1 row holds current and previous JSON, capped at 750,000 bytes each (below the documented 2 MB row limit with overhead). A deployment must verify seed size and integrity and enforce the same bound on seed/restore. CORS is a browser policy, not access control. Do not expose private data or bypass existing access rules.

## Free-plan preflight (public documentation, not account verification)

- Workers Free: 100,000 daily requests, account-wide; 10 ms CPU per cron invocation. 50 users continuously polling one endpoint every two minutes plus 720 scheduled invocations is 36,720 requests/day before other traffic. Verify shared headroom, real CPU, bandwidth/abuse, and no paid services.
- D1 Free: 5 million rows read/day, 100,000 rows written/day, account-wide. Budget reads/writes including seed, reservation, publish, and recovery; measure actual SQL metadata. Verify existing usage.
- AWC publishes cache files once per minute and rate limits at 100 requests/minute. Review provider guidance for the 130-station batch before activation; no full global cache parsing without demonstrating CPU and field parity.

References: https://developers.cloudflare.com/workers/platform/limits/ , https://developers.cloudflare.com/d1/platform/limits/ , https://developers.cloudflare.com/d1/platform/pricing/ , https://aviationweather.gov/data/api/ .

## Remaining gates

1. Run exact-head offline CI, compare behavior to Python collector (including actual saved response fields), and verify SQL on a local D1/SQLite runtime with fault/overlap tests. The memory-store tests are not proof of D1 runtime behavior.
2. Wire the deployment entry point and approved registry, seed a validated existing snapshot (no provider request), integrate equivalent METAR watchdog/heartbeat and independent backup/restore, and test the real Free-plan runtime using synthetic data. Do not use existing Cloudflare credentials without authorized executor. No production route, DNS or secret changes from this draft.
3. Integrate the browser read path only after verifying origin/access/workplace connectivity and fallback behavior. Never replace fresher data with an older fallback. Retain observation-age warning at 65 minutes. No change to TAF, ATIS, NOTAM, app version or read-only METAR validation task.
4. Verify authorized production account/quotas and rollback before cutover. Stop the existing collector, verify it is no longer active, then activate one two-minute collector. Avoid duplicate requests. Verify several actual scheduled cycles, original observation times, end-to-end availability, retention diagnostics and watchdog. Roll back without concurrent collectors if any gate fails.

No claim of deployed infrastructure or operational acceptance.
