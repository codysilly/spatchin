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

## December 4, 2026 results

Native Windows 11 and CPython 3.13.6. The largest tested size and phase results will be recorded after the full job returns. The small runs verified the request, acceptance and publication path before authorizing a larger rehearsal. Full-production approval requires the checks in [the operator runbook](NOTAM_OPERATIONS.md#windows-restoration-after-the-lookback-expires).
