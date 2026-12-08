# Offline ATIS streaming engine

[SPA-98](https://linear.app/codesilly/issue/SPA-98/implement-shared-real-time-atis-streaming-backend) Phases 1–4 use a deterministic, in-process provider and a local SQLite database. The simulator can freeze a bulk response, release publications during its delay, replay a bounded trace, split transport chunks, emit keepalives, inject errors, and simulate silence. It uses a virtual clock and no sockets.

## Baseline verified on December 7, 2026 (America/Chicago)

- Fetched main at `2ce65a17532da77bbfe9b02db8b3954c0ed2ead1`. Changes since the audit pin `034cb5d4739a02e7d254eaca15bfe9716ddfe84c` were limited to existing ATIS, METAR, NOTAM and TAF data snapshots.
- [SPA-69](https://linear.app/codesilly/issue/SPA-69/verify-hourly-atis-scheduler-and-supervised-github-cron-cutover) records a ten-minute Cloudflare dispatch and retirement of GitHub cron fallback. The pinned workflow is dispatch-only, and the collector makes one logical `/stations` and one `/all` request per ordinary cycle. Nominal cadence implies 144 cycles and 288 logical requests per 24 hours. Existing GitHub run records show 13 consecutive successful dispatches at approximately ten-minute intervals from 01:00:48Z through 03:00:48Z on December 8, including two inspected retrieval and commit steps. These records establish the sampled GitHub cadence, while the initiating Cloudflare configuration and account-wide request totals remain unverified. [First sampled run](https://github.com/codysilly/spatchin/actions/runs/47958861409) · [Last sampled run](https://github.com/codysilly/spatchin/actions/runs/47975393715)
- The new engine loads the approved C070 registry and retains reports per airport and report type. It applies the existing 45-minute freshness threshold to source time and last-good receipt time separately. The production collector and browser reader run through their existing entry points.

## Running the offline checks

```powershell
python -B -m unittest discover -s tests -p 'test_atis_stream*.py' -v
python -B -m unittest discover -s tests -p 'test_update_atis.py'
node --test tests/atis-reader.test.cjs tests/atis-watchdog.test.cjs
```

`Store(path, airports, create=True)` explicitly creates a new local simulation database. Reopen with `create=False` to preserve checkpoints and request accounting. Use one database on a local filesystem and keep its adjacent lock and SQLite sidecars in place. The OS holds the collector lock for the open store's lifetime. Process-kill tests cover lock release and rollback or durability across a crash using SQLite WAL with `synchronous=FULL`. Power-loss durability has not been tested.

`Collector.bootstrap()` is an explicit simulated bulk request. The replay candidate is captured before that request and rewound by ten minutes by default. A stable filter/catalog fingerprint and an integer replay position govern resume separately from the durable high-water ID. A changed filter/catalog, expired replay period, rejected cursor, or failed baseline requires explicit recovery. Recovery retains available last-good reports and records uncertainty. Tests verify latest-state convergence for the synthetic trace. Historical completeness remains unknown. Ambiguous checkpoint/order or failed SQLite operations halt collection.

`Collector.stream_once()` consumes one simulated connection. `Collector.run(until=...)` retries transport failures against persistent cooldown and the caller's deadline. A complete rejected payload with an attributable ID is quarantined with bounded evidence. Partial events never advance the cursor. Equal-time conflicts preserve the last good report and flag the affected airport/report type. The provisional 45-second transport silence policy is independent of report freshness.

One database reserves up to one initial stream, five reconnects, five bulk snapshots and two station-list requests. These are simulation limits from the final audit. The reservation commits before the simulated call. Interrupted attempts remain counted, Retry-After survives restarts, and the first simulated HTTP 429 stops the trial. This package contains no live transport or dashboard/publication integration.

## Phase 5 boundary

The simulation still assumes the provider accepts a rewound decimal .NET tick cursor and that its filtered replay behavior matches the test model. Actual cursor semantics, latency, host reliability, publisher and workplace-browser access, publication terms, and resource headroom require separate evidence. GitHub Pages currently publishes from the root of `main`. Merging would initiate publication even though the ATIS acquisition workflow is dispatch-only and this change adds only PR-triggered offline tests.
