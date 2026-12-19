# Windows NOTAM replacement rehearsal

SPA-141 / SPA-155 uses an offline rehearsal of the supervised Windows recovery. The fixture creates a protected local SQLite ledger with the December 1 failure shape, a local Git repository, and a simulated public reader. Python socket access is blocked. The fixture uses the production replacement, accounting, transaction, projection and Pages delivery code with synthetic provider and publication endpoints.

## Run the rehearsal

```powershell
python -B scripts/notam/benchmark_nms_replacement_windows.py --identities 1000 --associated 120 --padding 1320 --private-feature-padding 19400 --database-mib 24
python -B scripts/notam/benchmark_nms_replacement_windows.py --identities 10000 --associated 1193 --padding 1220 --private-feature-padding 18800 --database-mib 165
python -B scripts/notam/benchmark_nms_replacement_windows.py --identities 30000 --associated 3580 --padding 1320 --private-feature-padding 19400 --database-mib 495
python -B scripts/notam/benchmark_nms_replacement_windows.py --identities 107417 --associated 12820 --padding 1320 --private-feature-padding 19400 --database-mib 1772
```

Run one size at a time. The launcher checks available physical memory, commit and filesystem space before dispatching its isolated synthetic worker. A Windows Job measures peak private commit and enforces a memory cap. The launcher stops the job if system headroom falls below 1 GiB commit, 512 MiB available physical memory or 2 GiB disk. It samples simultaneous process-tree working set and file sizes every 100 ms. The operating system also reports the Python child's high-water working set between samples. A short process-tree peak can fall between samples. The sum includes each process's share of shared resident pages. Jobs that fail or stop do not provide successful sizing evidence.

The corpus contains approximately three quarters AIXM/SOAP Initial Load records and one quarter global GeoJSON notices. Both use literal C070 associations and non-C070 entries. The second delta introduces newer revisions. The fixture uses 48 historical attempt rows (including the held conflict), positive response and call history, a pending recurring publication and a verified predecessor. The largest run counts distinct identities from the candidate and verifies all 130 publication entries. The separately generated old baseline has the same shape. Its SQLite copy is SHA-256 verified and checked read-only before acquisition.

Artificial padding is deterministic ASCII in non-C070 notice text and in a valid GeoJSON foreign member on associated features. The private foreign member is retained in original features and revisions and excluded by the existing public projection. It increases serialization and write load without inflating the published operational text. Freed SQLite pages simulate populated file size and reuse; they do not stand in for real historical records. Fixture shape, compressibility, revision distribution, cache and available host resources affect the measurements. All record, byte and time guards stay active. The synthetic clock advances across the three-minute account gates. Wall-clock results exclude the real waits, FAA transfer latency, and an actual Pages deployment.

SQLite write totals count successful `xWrite` bytes at the SQLite VFS, including repeated writes to the same pages. Database and rollback-journal counts are independent of the peak on-disk file lengths. They do not include NTFS metadata, physical device write amplification or Git writes. Temporary disk is the largest sampled logical size of the synthetic tree including the backup and Git scratch. Some measured function times are nested within larger phases.

## December 19, 2026 continuity checks

The four commands above completed on native Windows build 26300 with CPython 3.13.6, SQLite 3.50.4 and Git 2.56.0. The smaller runs exercised intermediate SPA-176 working copies. The full run used the source and tests committed in `d44f735f97e6c6cf18e8c32ee2f7ab4d5fba2e55`. The system volume had less than the full run's 14,369,685,504-byte admission floor. Only the benchmark process used an existing secondary NTFS scratch volume for that run. All memory, commit and storage guards remained active.

| Synthetic identities | Decoded MiB | Verified backup MiB | Sampled peak working set MiB | Peak job commit MiB | Peak scratch MiB | Public bytes | Seconds |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 4.11 | 24.04 | 93.19 | 98.30 | 50.27 | 75,591 | 12.43 |
| 10,000 | 39.29 | 165.18 | 277.07 | 288.63 | 350.40 | 595,288 | 69.10 |
| 30,000 | 123.56 | 495.48 | 834.74 | 840.73 | 1,053.96 | 1,754,815 | 188.89 |
| 107,417 | 442.69 | 1,773.61 | 2,932.97 | 2,937.75 | 3,772.63 | 6,246,586 | 646.38 |

The full run used 12,820 C070-associated identities, three synthetic attempts and seven simulated calls including continuation. It verified all 130 entries, local Git delivery and exact bytes. The minimum available system commit, physical memory and disk were 13.14, 14.38 and 175.07 GiB respectively. The benchmark exercises the earlier unaccepted conflict path. It uses synthetic history and cannot establish the cost of scanning a populated indexed ledger or forecast the next live public snapshot size.

Run `python -B -m unittest tests.test_nms_continuity tests.test_nms_indexed_candidate tests.test_nms_operations -v` for the indexed scenarios. These use newly created protected stores, injected transports and local Git. They cover a staged accepted cycle, concurrent writers, expiry, interruption, rollback, quarantine carry-forward, archival, exact delivery and later deltas. Keep any rehearsal using protected evidence outside every checkout. Never use its approvals for production. See [the operator runbook](NOTAM_OPERATIONS.md#windows-restoration-after-the-lookback-expires) for the separate live gates.

## December 4, 2026 results

Native Windows 11 build 26300, x64 CPython 3.13.6 and SQLite 3.50.4. The full run used the collector and benchmark code in `bdd6f1b25eb06a95acd89d72dbcb63e3ac76f5a6`. It completed all three synthetic attempts, atomic acceptance and local Git delivery with exact public-byte verification. The 1,000-identity end-to-end run was repeated on `ae016ee8ac06c3282f3da29fd58f4ea4f5f2da8d`, which includes first-delivery predecessor verification, standalone budget-review fencing and protected hot-journal recovery. The full-size result covers the earlier revision. The end-to-end repeat and regression suite cover the later checks.

A native subprocess exited during atomic acceptance with a hot rollback journal. Before the repair, retrying through the old journal recovery path failed after SQLite removed the journal. With the repair, ordinary writer access stopped with the journal intact. The supervised recovery archived its exact bytes, retained the journal and restored the old accepted state and accounting. The same acceptance approval then completed without another provider call.

| Fixture size | C070-associated | Decoded candidate | Serialized prior state | Populated DB | Wall clock |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 120 | 4.11 MiB | 7.10 MiB | 24.01 MiB | 13.29 s |
| 10,000 | 1,193 | 39.29 MiB | 68.09 MiB | 165.02 MiB | 88.53 s |
| 30,000 | 3,580 | 123.56 MiB | 213.04 MiB | 495.03 MiB | 267.23 s |
| **107,417** | **12,820** | **442.69 MiB** | **763.20 MiB** | **1.73 GiB** | **794.15 s** |

The 10,000- and 30,000-identity runs used the earlier fixture preparation, before backup measurement was added. The full run split the identities into 80,562 Initial Load records and 26,855 distinct delta identities. The accepted serialized SQLite state was 800,276,505 bytes. The 1.73 GiB starting database contained 1,008 MiB of synthetic reusable pages. Historical attempts and responses were present, but their byte distribution and the small verified predecessor fixture differ from a production ledger and its Git history.

| Full-size phase | Elapsed |
| --- | ---: |
| Protected backup and digest/integrity verification | 8.69 s |
| Initial Load decoding and association across six invocations | 222.34 s |
| Delta reconciliation across six invocations | 56.22 s |
| Approval ledger hashing across 16 checks | 21.06 s |
| Request bookkeeping across 16 reservations and response records | 147.80 s |
| Acceptance review including candidate digest and projection | 81.53 s |
| SQLite acceptance including revalidation and archival | 107.22 s |
| Publication generation across four projections | 3.59 s |
| Publication review | 13.91 s |
| Local Git delivery and exact public verification | 25.85 s |

| Full-size resource | Observed |
| --- | ---: |
| Sampled process-tree peak working set | 5.16 GiB |
| Windows job peak private commit | 5.55 GiB |
| System commit headroom at admission / minimum | 17.70 / 11.98 GiB |
| Available physical memory at admission / minimum | 18.19 / 13.44 GiB |
| SQLite database / rollback journal VFS writes | 10.10 GiB / 17.22 MiB |
| Peak SQLite database / rollback journal logical lengths | 2.39 GiB / 1.62 MiB |
| Verified backup size | 1.73 GiB |
| Peak synthetic temporary tree, including backup and Git scratch | 4.34 GiB |
| Volume free space at admission / minimum | 25.37 / 21.03 GiB |
| Exact verified replacement publication | 6,246,586 bytes |

The target workload completed with the existing SQLite storage and bounds on this Windows host. For production preflight, budget the measured process-tree memory and commit plus room for concurrent workloads, and apply the existing disk floors to the actual database size. Allow space for the verified backup, archival growth, additional provider evidence and Git scratch. The rehearsal does not establish minimum production host specifications or validate the live provider response shape, actual production ledger, public availability, deployment timing or owner authorization. Follow [the operator runbook](NOTAM_OPERATIONS.md#windows-restoration-after-the-lookback-expires) before any live attempt.
