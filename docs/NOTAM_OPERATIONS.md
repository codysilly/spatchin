# Spatchin v0.9 NOTAM operations

[SPA-18](https://linear.app/codesilly/issue/SPA-18/coordinate-refreshes-and-request-budgets) uses one Windows collector, the existing `FAA_NMS_PRODUCTION` ledger, and the current GitHub Pages source. Run these commands from the reviewed Spatchin checkout on the ledger owner's Windows account. Owner approval for each mutating operation is tracked separately. A printed digest identifies the operation to approve.

## 1. Read-only preflight

```powershell
$Python = (Get-Command python.exe -ErrorAction Stop).Source
$Ledger = Read-Host 'Exact ledger directory from the protected installation record'
if ($Ledger -notmatch '^G:\\' -or !(Test-Path -LiteralPath $Ledger -PathType Container)) {
    throw 'Expected the existing authoritative ledger on the designated volume'
}
$Nms = @('-E', '-s', '-B', 'scripts/notam/nms_operations.py', '--store', $Ledger, '--account', 'FAA_NMS_PRODUCTION')
$Task = 'Spatchin-NMS-Production'

git status --short --branch
git rev-parse HEAD
& $Python @Nms status
Get-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue | Select-Object TaskName, State
```

The designated Windows collector uses the existing protected G: ledger. Before running the commands, verify its canonical path, owner, DACL, account and history-import marker against the protected installation record. A matching drive letter alone is insufficient. Stop on any discrepancy. Never initialize an empty ledger, switch to the former LocalAppData default, or use a diagnostic copy for a live operation.

Compare the installed commit against the reviewed release. Review the clock, latest accounted attempt, three-minute interval, active reservation, recovery state, watermark and other clients. Confirm directly that all other clients using this logical account remain paused and account for any activity outside this ledger. Report any unknown accounting to the owner. Keep credentials out of the outputs. The preflight does not check credential presence.

The `lookback_expires_utc` field is the 24-hour wire lookback deadline. Allow time for OAuth and the delta response before that boundary. If continuity expires, report `DELTA_GAP` and stop. The accepted cursor stays in place. A new Initial Load would require a separate decision.

## 2. Review and authorize one catch-up delta

```powershell
$Watermark = Read-Host 'Owner-reviewed continuity watermark in UTC'
$Delta = & $Python @Nms review-delta --expect-watermark $Watermark | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Catch-up review failed' }
$Delta | ConvertTo-Json -Depth 8
```

Send the owner the operation digest, watermark, expiry, accounting status and evidence that other account clients are paused. Ask for separate approval of the exact digest and the external-account attestation. Review can run again if ledger evidence changes. Authentication, the global request, and private acceptance are one operation. The request lower bound is the accepted cursor, and the next cursor is the actual reserved request start rounded down to the second, less one second.

## 3. Execute the approved catch-up

Use the existing authorized credential environment in this process. If owner-authorized credential readiness needs checking, `& $Python @Nms runtime-ready` reports presence without network I/O or credential values.

```powershell
$ApprovedDelta = Read-Host 'Owner-approved catch-up SHA-256'
if ($ApprovedDelta -cne $Delta.approval_sha256) { throw 'Digest differs from reviewed operation' }
& $Python @Nms catch-up --expect-watermark $Watermark --approve $ApprovedDelta --external-history-attested
if ($LASTEXITCODE -ne 0) { throw 'Catch-up failed. Review status.' }
& $Python @Nms status
```

Expected result is `ACCEPTED_PRIVATE_NOT_PUBLISHED` and an advanced watermark. Check account counts and the last accepted delta. Transport failures remain accounted. A request may have reached the provider even if the client received no response.

### Review and recover a retained conflict offline

Use this path for the latest failed delta when its hold is `CONFLICT` and the exact response is retained. Keep collectors paused. Recovery supports an empty publication state or a pending recurring cycle whose prior watermark and last verified publication match the accepted ledger. A recurring review binds the existing publication state and the exact candidate projected with the pending cycle's freshness policy. The failed attempt stays `FAILED_ACCOUNTED`. The original data-call reservation and the accepted cursor determine the wire lower bound and next cursor. Older ledgers record the reservation and accepted cursor without separately recording the wire URL or the response digest. Obtain the expected SHA-256 directly from the retained blob during diagnosis and compare it in the review. The digest identifies the locally retained bytes.

```powershell
$Evidence = @('--attempt', (Read-Host 'Reviewed attempt ID'), '--response-sha256',
    (Read-Host 'Reviewed retained response SHA-256'), '--expect-watermark',
    (Read-Host 'Reviewed accepted watermark UTC'))
$Decision = & $Python @Nms review-retained-delta @Evidence | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Retained response review failed' }
$Decision | ConvertTo-Json -Depth 8
```

`OWNER_DECISION_REQUIRED` identifies an exact pair of different GeoJSON features at the same revision time and with no C070 association. When the proposed treatment is to preserve both originals privately without choosing an authoritative variant, add the reviewed pair digest and re-run the review. Other unresolved errors stop recovery.

```powershell
$Evidence += @('--preserve-unresolved-pair', $Decision.unresolved_pair_sha256)
$Recovery = & $Python @Nms review-retained-delta @Evidence | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $Recovery.status -ne 'REVIEW_ONLY') { throw 'Recovery candidate unavailable' }
$Recovery | ConvertTo-Json -Depth 8
$ApprovedRecovery = Read-Host 'Owner-approved retained response recovery SHA-256'
if ($ApprovedRecovery -cne $Recovery.approval_sha256) { throw 'Digest differs from reviewed operation' }
& $Python @Nms recover-retained-delta @Evidence --approve $ApprovedRecovery
if ($LASTEXITCODE -ne 0) { throw 'Recovery failed. Review status.' }
& $Python @Nms status
```

If execution was interrupted, the same command and approval either complete the transaction or report `ALREADY_RECOVERED`. Follow the SQLite journal procedure in section 9 if a hot journal blocks read-only status. Check the original response retrieval time, the recovered watermark, the revised lookback deadline and unchanged accounting. For initial publication, continue with section 4. For a pending recurring cycle, obtain owner approval to deliver the exact manifest in the retained recovery review, then resume the existing cycle with its original standing digest.

```powershell
$PendingStanding = Read-Host 'Standing SHA-256 from the existing pending cycle'
$Delivered = & $Python @Nms recover-publication --approve $PendingStanding | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $Delivered.status -ne 'PUBLIC_DIGEST_VERIFIED' -or
    $Delivered.sha256 -cne $Recovery.manifest.sha256) { throw 'Recurring publication needs review' }
& $Python @Nms status
```

Both recovery commands make zero FAA requests. A separately approved retained-response recovery binds the exact bytes and original pending cycle. A manual delivery of that recovery must still be inside the reviewed cursor lookback window at every push. The original retrieval time and stale warning remain in force, even when the two-hour display threshold has passed. Automatic delivery-only ticks cannot publish a retained-response recovery. Obtain a fresh standing approval for the new pinned release before updating the existing disabled launcher. Confirm its original principal, protected credential handling, schedule and two-hour freshness before separately authorized activation.

### Recover a recurring private candidate size failure

For a `CANDIDATE_SIZE_LIMIT` hold, the revised collector can review the exact
retained response of the latest failed recurring cycle. Use the same attempt,
response digest and accepted watermark arguments with `--isolate-revision-conflicts`
for both review and recovery. The review requires the existing pending publication
state, binds the failure and candidate bytes, and reports the proposed cursor
deadline and separate publication approval. A replay that exceeds the candidate
or publication bounds continues to fail.

The recurring reconciler caps the compact representation at 640 MiB before
compression. The format stores current revisions and exact duplicate fields
through local references and preserves original features and all ledger
responses. The collector reads both previous state encodings. A collector
without the compact reader cannot open the newly accepted candidate.
`status` and the retained-delta review report raw, stored, and remaining candidate
bytes. The capacity warning starts at 80% of the representation limit. The disk
readiness calculation in `status` also runs before a new request reservation.
Available candidate bytes alone cannot establish capacity for sustained acquisition.

Before private acceptance, pause the task, verify a protected quiescent backup,
check available disk and commit headroom, and obtain owner approval of the review
digest. Apply recovery before the proposed cursor deadline. If approved, use the
review's `publication_approval_sha256` with `recover-publication`. Verify the
resulting digest and the displayed freshness and coverage. Install and activate
a capable pinned release only under its separate standing approval. The original
attempt and response remain accounted.

### SPA-176 indexed storage rehearsal

The indexed candidate keeps catalog entries, individual revisions, unresolved
records, conflict evidence and quarantine observations in the existing private
SQLite ledger. Immutable records share content-addressed rows. The raw provider
responses remain intact in the account ledger. Keeping decoded evidence rows
alongside the responses allows indexed reads without repeatedly parsing large
original responses or depending on a future decoder for exact reconstruction.
Existing raw response provenance and ordering survive migration.

Recurring reconciliation reads current records and the relevant unresolved
revisions for identities in the incoming delta. Quarantine replay checks use
indexed fingerprints. Publication streams current catalog records in their
accepted order and uses the same public and private projection rules. The
671,088,640-byte recurring limit applies to the logical writes for one accepted
delta. Status reports the byte count of the last indexed write, the 140-byte
state marker and the remaining budget for a write of that size. SQLite and the
raw-response store still grow as evidence accumulates. The existing public
snapshot size limit and SQLite integrity checks continue to apply.

Scheduled cycles, manual status, review and recovery run the whole-database
SQLite `quick_check`, including archived pages. Scheduled preflight groups the
replacement, state and accounting reads in one checked snapshot. Publication
likewise reads the accepted state and its indexed projection in one checked
snapshot. Reservation and private acceptance keep separate checks at their
write connections. Full checks still take time as the ledger grows. The
recurring accounting guard streams attempts in ID order to recompute the
approval digest and checks the exact ledger counts. Older attempts still
contribute to guard time. Record checksums verify indexed bodies as they are
read. Replacement reviews also stream and verify bodies from prior generations.

Rehearse only in a new, access-restricted directory outside the checkout.
Use `nms_ledger_copy.py <source-directory> <new-private-directory>` to take a
SQLite online backup. The source opens read-only and the backup releases its
read lock between steps. SQLite can restart the copy after concurrent commits.
Keep the original rehearsal snapshot and use the same copy command to create a
second sealed copy for migration. The copy includes the database and its
history-import marker, with a fresh protected rollback journal. Production
operations files and external capture directories stay at their source. Use
isolated fixtures for tests that also exercise the operations files.

Run `nms_candidate_migration.py <second-sealed-private-copy>` with the supported
Python runtime. The migration checks the copy seal and verifies ordered
reconstruction before committing. It preserves the private publication bytes,
watermark, request accounting and response rows. Keep copies inside the
protected storage boundary. Following an interrupted rehearsal, use the
existing journal recovery procedure on the **copy**, then repeat migration.
Migration requires enough free disk for twice the copied database size and
still decodes the legacy candidate once. Allow additional working memory and
system commit for that one-time operation.

The same recurring disk calculation serves status and the pre-reservation
guard. It reserves space for the incoming response, indexed writes and
rollback, publication scratch and the existing private handoff. The warning
appears when available disk falls below 125% of that floor. Track physical
database, journal, verified backup and publication size independently of the
per-delta byte limit. Production migration, installation and activation require
separate authorization.

### SPA-176 production migration procedure

1. **Resolve pending publication on the effective release first.** Use
   section 9 only for a still-fresh pending manifest with its original approval.
   Verify Git source, public bytes, the saved verified receipt and cleared pending
   field. Record the watermark, lookback expiry, accounting and public digest.
   Stop on an unresolved hold, active or uncertain reservation, replacement
   operation or hot journal. If the cursor has expired with a staged publication,
   leave the pending evidence intact and follow the supervised replacement
   procedure in section 9. Never publish an expired stage to clear a guard.
2. **Establish a quiescent rollback point.** Under separate owner approval
   disable the scheduled task and confirm the collector and other clients
   are idle. Pin the existing release and approved migration commit, retain
   the launcher configuration privately, and apply the quiescent NTFS
   backup verification under section 9's supervised replacement procedure.
   Preserve the original database, persistent journal, import markers, operations state, staged
   bytes, receipts and external captures. Record file hashes, ownership,
   ACLs and ledger status. The SQLite copy utility alone omits some of those
   files and is insufficient for rollback.
3. **Size the work before copying.** Budget the complete backup and the
   complete staged tree on their respective volumes. The sealed working
   copy consumes approximately one database size before migration and then
   requires at least twice its current database size in *additional free
   space* to proceed. Budget each separately retained copy and the existing
   recurring storage requirement. Check available physical memory and
   system commit headroom against the peak from a representative native
   Windows migration with margin. The one-time migration decodes the legacy
   candidate and has different resource needs from an indexed recurring
   cycle. Recheck free space after copying and before cutover.
4. **Migrate a sealed copy on the approved commit.** With the source still
   quiescent, run `nms_ledger_copy.py` against the frozen source and a fresh
   protected working directory outside the checkout, then run
   `nms_candidate_migration.py` against that sealed copy. Preserve the full
   backup separately. Verify full SQLite `integrity_check`, schema version,
   exact attempt/call rows and retained response hashes, indexed
   reconstruction, watermark, hold and reservation, private publication
   bytes and manifest. Prepare the staged tree with the migrated database
   and its verified cold journal and the original operation and capture
   files. Confirm the authoritative tree has not changed since backup.
5. **Gate cutover and rollback separately.** Under cutover authority, keep
   tasks disabled and retain the original protected tree. Place the staged
   tree at the original canonical path on the same NTFS volume, preserving
   ownership and ACLs. Verify with the approved indexed release at that
   path, including the verified and empty pending publication state,
   unchanged accounting and public digest, before any separate install or
   activation. If verification fails before any new reservation or
   publication, keep both trees and restore the original tree at the same
   path with the prior compatible release. Verify the recorded hashes, ACLs,
   accounting and publication receipt with that release. After any new
   reservation, publication or uncertain action, stop with collectors
   disabled and reconcile current accounting and publication before any
   restoration. Obtain a new release-bound standing approval before
   installing the launcher and separate authority before activating it.

## 4. Review the exact publication candidate

```powershell
$Candidate = & $Python @Nms review-publication | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Candidate review failed' }
$Candidate | ConvertTo-Json -Depth 8
& $Python @Nms serve-review --sha256 $Candidate.manifest.sha256
```

Open the printed loopback URL in a private browser window on the collector. Keep the URL within the local session and close the browser and server when done. Review all 130 entries, the airport and literal runway lists, complete LOCAL_FORMAT where supplied, missing-text disclosure, SCAN, source label, retrieval UTC, UNKNOWN coverage and freshness, including desktop and narrow layouts. Exercise a failed same-origin refresh in the browser and confirm the last accepted reader remains visible. Review source terms and any current legal notices before publication.

Check the staged copy independently with Windows file size and SHA-256.

```powershell
$Copy = & $Python @Nms stage-review --sha256 $Candidate.manifest.sha256 | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Private staging failed' }
if ((Get-Item -LiteralPath $Copy.path).Length -ne $Candidate.manifest.bytes) { throw 'Byte count differs' }
if ((Get-FileHash -LiteralPath $Copy.path -Algorithm SHA256).Hash.ToLowerInvariant() -cne $Candidate.manifest.sha256) { throw 'Digest differs' }
```

Send the owner the operation digest, manifest, 130-airport count, retrieval time, review conclusions and source-terms confirmation. Obtain explicit permission to release the specified bytes and update the existing Pages source. Keep specimens, private snapshots, and local review captures in protected storage.

## 5. Publish the initial candidate

```powershell
$ApprovedPublication = Read-Host 'Owner-approved initial publication SHA-256'
if ($ApprovedPublication -cne $Candidate.approval_sha256) { throw 'Digest differs from reviewed operation' }
& $Python @Nms publish-initial --approve $ApprovedPublication
if ($LASTEXITCODE -ne 0) { throw 'Publication pending or failed. Review status.' }
```

The publisher compares the current public and repository bytes to the reviewed legacy snapshot before an initial push. It creates a commit in private scratch containing only `data/notams.json` over the fetched `main` tree. A normal fast-forward push preserves unrelated files and refuses a concurrent branch advance. Follow the repository's existing branch policy. A rejected push or delayed deployment can be recovered with the same approval and exact bytes. The helper checks an existing byte match before creating a commit.

## 6. Verify deployment and browser delivery

```powershell
& $Python @Nms verify-publication
gh run list --repo codysilly/spatchin --workflow 'pages-build-deployment' --limit 10
Start-Process 'https://www.spatchin.com/'
```

Check for `PUBLIC_DIGEST_VERIFIED` and a successful Pages deployment of the reported Git commit or a descendant carrying the identical snapshot. Check the live browser display against the protected review and record the public retrieval time. A browser reload or background check shows the existing file's retrieval time. The browser checks the same-origin snapshot with HTTP cache revalidation; its network request does not invoke the collector.

## 7. Authorize recurring operation

Set the acquisition interval and Pages publication cadence to **one elapsed hour**, with **STALE at two hours** from retrieval. At steady state, this allows up to 24 authentication and delta pairs and 24 NOTAM source commits per 24 hours, subject to the existing account-wide request ledger, three-minute provider minimum interval, and 24-hour lookback. A local scheduler tick runs every 15 minutes to absorb scheduling drift. Early ticks make no provider or Pages requests. The stale label concerns snapshot age and leaves coverage UNKNOWN. Review the interval, freshness, account budgets, recurring publication, credential inheritance, runtime identity, Git auth, and local/private retention with the owner before activation.

```powershell
$Release = (git rev-parse HEAD).Trim()
$Policy = @('--release-commit', $Release, '--interval-hours', 1, '--freshness-hours', 2,
            '--isolate-revision-conflicts')
# Append '--resume-staged-publication' only when reviewing that additional policy.
$Standing = & $Python @Nms review-standing @Policy | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Standing review failed' }
$Standing | ConvertTo-Json -Depth 8
```

Use a clean, pinned checkout and the same Windows identity that owns the ledger. Task Scheduler password logon can run after sign-out and reboot if this account has batch-logon rights, access to the protected NTFS store, and an authorized provider environment and Git credential helper in its noninteractive session. S4U and an interactive terminal's process-local variables cannot establish this. The assignment did not test the designated account's unattended credentials, task registration, reboot, sign-out or reconnection. Validate these in the authorized activation window. Leave the task disabled if a different principal, credential storage or permissions would be needed. Keep the pinned checkout available and obtain a new standing digest for upgrades. [Windows task logon methods](https://learn.microsoft.com/en-us/windows/win32/taskschd/principal-logontype)

Each published candidate adds a potential Git revision, including when the contents are unchanged and new retrieval evidence advances. Use the candidate review's raw and compressed byte counts to estimate retention. At one hour, annual raw snapshot volume is about `8,760 × manifest.bytes`; estimate full compressed blobs with `8,760 × compressed_snapshot_bytes` and measure actual Git pack growth with `git count-objects -vH` over time. Git packing can reduce the latter. Compare with the recommended 1 GB Pages source limit, 1 GB site limit, 10 builds per hour and 100 GB per month of Pages bandwidth. Include existing weather traffic. This operator refuses snapshots beyond 50 MiB. Track disk usage as private versions and provider responses accumulate. An architecture change, history rewrite, or retention-policy change requires separate authorization. [GitHub Pages limits](https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits) · [GitHub large-file guidance](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github)

### Approval for revision conflict isolation

SPA-155 introduces the optional `--isolate-revision-conflicts` policy. Keep the designated collector paused until the owner approves the change in policy, the release, and its new standing digest. Supply the flag to both `review-standing` and `task-config`. The generated cycle arguments carry the approved policy. The previous off-catalog preservation option is a separate standing policy.

Distinct GeoJSON originals for the same source identity and revision instant trigger quarantine. UTC-equivalent revision timestamp spellings still identify the same instant. An accepted prior original must match a retained response, including the capture receipt for a replacement delta. Quarantine retains the originals, their response digests and retrieval times, and each variant's literal C070 airport associations. The candidate, unaffected updates and global replay cursor commit together. The public projection withholds the identity and marks all affected airports incomplete. The airport reader, runway views and SCAN show that limitation independently of snapshot age.

For offline recovery of a retained `CONFLICT` response, use the existing exact-attempt, digest and watermark arguments with `review-retained-delta --isolate-revision-conflicts`. Privately review the affected airports, unchanged request history, new cursor, lookback deadline and proposed publication manifest. The reviewed recovery digest binds the policy, retained evidence and candidate bytes. Apply it only with separate owner authorization using `recover-retained-delta --isolate-revision-conflicts` and the same evidence. The recovered cursor must still be inside the 24-hour lookback when acceptance runs. For a pending recurring publication, use `recover-publication` with the separate `publication_approval_sha256` from that review, after the owner approves those exact bytes. The new reader code must be deployed before any snapshot with incomplete coverage is published.

Replays, later revisions, missing identities and restarts leave quarantine open. Resolving it requires authoritative FAA evidence for the exact identity, review against the preserved originals and response digests, and explicit owner approval of the resulting state and publication. The supervised procedure in section 9 can carry the open quarantine across a replacement with a separate isolation approval. It never chooses a variant or clears a hold. Keep any release that reads this ledger capable of honoring quarantine.

### Optional delivery of an already staged recurring snapshot

The default remains a stop on pending publication. To review a delivery-only tick, append `--resume-staged-publication` to `$Policy` **before** both `review-standing` and `task-config`. Obtain a new owner-approved digest for the exact release and flags. The new option cannot be applied retroactively to an earlier pending cycle. It does not authorize another acquisition or change the interval, freshness, budget or provider retry policy.

On a pending tick the operator checks the original approval, active reservation, holds, replacement control, accepted delta receipt, accounting times, retained response checksum, watermark, projected manifest and exact private stage. A normal accepted recurring cycle with the same opted-in policy can deliver those bytes while fresh. A manual retained-delta recovery or an interrupted acquisition still needs its own review. A successful delivery-only tick ends without requesting a delta. The next scheduled tick observes the existing cadence.

Git delivery uses at most three ordinary push attempts per invocation. A failed push causes a refetch. An unchanged head stops the attempt. A forward change with the exact predecessor still present in Git and on Pages permits a rebuild of only `data/notams.json`. Each recurring push rechecks the pending record, stage and applicable deadline. Ordinary recurring snapshots must still be fresh. Section 3 describes the separate retained-response approval. A matching candidate already in Git requires verification only. After Pages returns the exact candidate, the operator fetches Git again, checks the bytes and requires a proven forward history for a changed head. A changed snapshot, unknown ancestry or unverified deployment leaves the pending evidence in place.

### Optional private revision-conflict preservation

The default standing policy keeps manual conflict recovery. The legacy `--preserve-non-c070-conflicts` and `--isolate-revision-conflicts` options are mutually exclusive. Only for a separately approved legacy policy, replace the isolation flag in `$Policy` with the preservation flag for both `review-standing` and `task-config`. Obtain owner approval for that digest and the pinned release before installation or activation. Keep isolation enabled when carrying open quarantine. Do not change the running task during development.

In an approved cycle, different GeoJSON features with equal source identity and revision time can be retained privately if all variants have explicit location evidence, no C070 association and an unresolved (not invalid or conflicting) association status. A new conflict for a catalog identity, a C070 association for that identity in the same response, or a cross-format conflict still stops reconciliation. Exact replays of an already preserved off-catalog conflict can be ignored if a newer accepted catalog revision exists; a new variant cannot use that exception. Original features remain in the private candidate and response ledger; the private unresolved index is not an authoritative variant. Multiple pairs can be preserved in one response. Previously preserved variants are recognized without creating duplicate pairs, including legacy digest-bound recovery entries. New private pairs contain both originals. The delta audit counts new pairs only. No conflict originals enter the public catalog or reader snapshot.

The transaction and publication guards still apply. If any other reconciliation error occurs, acceptance stops without advancing the accepted watermark or publishing a partial candidate. Request accounting and the retained response remain intact. No extra provider requests, automatic retries, or changes to the acquisition interval, continuity window or freshness limit are introduced. The manual recovery procedure remains available.

## 8. Install disabled, then activate

Obtain installation authority and a new standing approval for the pinned release first. Use the same `$Policy` reviewed in section 7. Treat the following as a private comparison of the intended collector arguments.

```powershell
$ApprovedStanding = Read-Host 'Owner-approved recurring operation SHA-256'
if ($ApprovedStanding -cne $Standing.approval_sha256) { throw 'Digest differs from reviewed operation' }
$Config = & $Python @Nms task-config @Policy --approve $ApprovedStanding | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $Config.initial_state -ne 'Disabled') { throw 'Task configuration failed' }
$Existing = @(Get-ScheduledTask -TaskName $Task -ErrorAction Stop)
if ($Existing.Count -ne 1 -or $Existing[0].State -ne 'Disabled') { throw 'Expected one disabled task' }
```

Use the existing protected launcher and bootstrap at the paths recorded in the designated host's protected installation record. Verify their hashes, ACLs, original Windows principal, logon method, executable, action and working directory privately. Under the specific installation approval, update the existing disabled registration through the protected launcher procedure. Compare its effective collector arguments with `$Config`, including the explicit G: store, account, release, initial anchor, standing digest and flags. Preserve protected credential inheritance and noninteractive Git authentication. Never register a second task or replace the protected launcher with a direct Python task action. Stop if these controls cannot be verified.

Confirm one disabled registration, a 15-minute trigger, one elapsed hour between eligible acquisitions, two-hour freshness and no concurrent instances. Keep it disabled until separate activation approval. Recheck status, exclusive ownership, headroom, continuity, accounting, published bytes and the absence of pending work before enabling. Observe the first naturally eligible cycle through verified delivery.

## 9. Status, stop, and recovery

```powershell
& $Python @Nms status
Get-ScheduledTask -TaskName $Task | Select-Object TaskName, State
Get-ScheduledTaskInfo -TaskName $Task | Select-Object LastRunTime, LastTaskResult, NextRunTime
Disable-ScheduledTask -TaskName $Task
```

Disable prevents new starts. Let a running task settle and inspect its status. Use `Stop-ScheduledTask -TaskName $Task` only if an immediate stop is necessary, and then inspect the durable reservation. If the task cannot start in its noninteractive environment, validate the exact principal and required credential presence under the authorized session. For network outages check Pages and continuity before resuming.

- **Initial publication pending**. Re-run `& $Python @Nms publish-initial --approve $ApprovedPublication` with the original digest. A moved branch is fetched again. Identical repository bytes skip the push and proceed to deployment verification.
- **Recurring publication pending after acceptance**. Inspect `status`, including `publication.pending.first_delivery_failure` when present. Its fixed code and UTC time record the first observed delivery failure. Absence of a code can mean interruption before persistence. Compare the pending manifest, stage, original standing approval, accepted cursor, account history, Git source and Pages. If fresh and separately authorized, use `& $Python @Nms recover-publication --approve $ApprovedStanding` for the existing cycle or the already approved delivery-only policy in section 7. Apply the separate approval requirements for a retained-delta recovery. These paths make zero FAA requests. If a deployment is pending, check its status before any separately authorized workflow action. Keep the last verified digest. Never push a stale candidate to clear the pending record. After lookback expires use the supervised replacement path below.
  - Manual recovery rechecks the accepted receipt, policy, request accounting and retained response checksum. Legacy receipts without a checksum qualify only for supervised archival after expiry. A restart before the manifest was recorded can finish staging under manual approval. Once a manifest exists, a missing or changed stage is a stop. Preserve the evidence for review. An automatic retry always requires an intact stage and fresh bytes.
  - After a lost acknowledgement, separately authorized manual recovery can verify an exact candidate already present in Git and on Pages without pushing again. Verification does not refresh its retrieval time. If the bytes are absent from Git, every push still requires an unexpired delivery window.
- **Interrupted acquisition or failed cycle without an accepted delta**. Disable the task, confirm no collector runs, and use the commands below after separate approval of the recovery digest and external account attestation. The interrupted attempt remains accounted. A clock rollback, conflicting provider revision, or other unresolved ledger evidence is a hold for owner review.

```powershell
$Recovery = & $Python @Nms review-interruption | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Interruption review failed' }
$Recovery | ConvertTo-Json -Depth 8
$ApprovedRecovery = Read-Host 'Owner-approved interruption recovery SHA-256'
if ($ApprovedRecovery -cne $Recovery.approval_sha256) { throw 'Digest differs from reviewed operation' }
& $Python @Nms account-interruption --approve $ApprovedRecovery --external-history-attested
& $Python @Nms status
```

If a hot SQLite rollback journal prevents a read-only open after a crash, verify the protected path, pinned release and quiescence, then run `& $Python @Nms recover-journal --confirm-sqlite-recovery` only with owner authorization. Ordinary writer opens stop on a nonzero journal header. The supervised command preserves the exact journal in the protected operations directory as `rollback-<SHA-256>.sqlite3-journal`. It verifies that archive before SQLite rolls back in exclusive mode and retains the protected persistent journal. Keep both files and verify the accepted watermark and accounting after recovery. The continuation window still governs every new delta. [SQLite hot-journal recovery](https://sqlite.org/lockingv3.html#hot_journals)

### Candidate failure diagnostics

The launcher returns a fixed diagnostic on stderr and exits unsuccessfully. `status` reports `latest_attempt_status`, `latest_attempt_error`, the ledger hold and any pending publication. A reconciliation failure after the response was retained leaves the attempt `FAILED_ACCOUNTED`, keeps the last accepted watermark and snapshot, and blocks another acquisition if there is a ledger hold or pending cycle.

Monitor `capacity.public_snapshot_bytes`, `public_snapshot_remaining_bytes` and `public_snapshot_warning`. The pending manifest takes precedence over the last verified one. `PUBLIC_SNAPSHOT_APPROACHING_LIMIT` starts at 80% of the unchanged 50 MiB bound. Track actual bytes and recent growth again after replacement. Estimate remaining updates by dividing remaining bytes by a measured positive mean increase per comparable update. A synthetic replacement size cannot establish the future live growth rate. Check `storage_required_bytes`, available free space, backup size, physical memory and system commit independently. An insufficient disk preflight stops before creating a new recurring pending record. The guard runs again at reservation.

| Code | Meaning |
| --- | --- |
| `CONFLICT` | Semantic notice conflict. Older releases also used this code for unrelated candidate errors. |
| `INVALID_CANDIDATE` | Invalid notice record, candidate structure or conflict archive. |
| `CANDIDATE_SIZE_LIMIT` | Candidate record count, serialized size or public projection exceeds a configured bound. |
| `CANDIDATE_SERIALIZATION_FAILED` | Candidate bytes could not be serialized. |
| `RESOURCE_EXHAUSTED` | Known memory or storage exhaustion reported by Python, the OS or SQLite. |
| `INTERNAL_ERROR` | Unexpected local failure without a more specific diagnostic. |

`PERSISTENCE_UNCERTAIN` takes precedence if failure accounting cannot be confirmed. A terminated process may leave an active reservation and no error code. Inspect the journal and accounting under section 9. The retained-delta procedure still requires the original `CONFLICT` hold, original standing policy, and exact reviewed evidence and approval.

### Windows restoration after the lookback expires

[SPA-155](https://linear.app/codesilly/issue/SPA-155/restore-interrupted-notam-acquisition) and [SPA-176](https://linear.app/codesilly/issue/SPA-176) require separate production authority. Use supervised replacement with a new all-classification Initial Load and two overlapping global deltas after lookback expires. Keep the scheduled task disabled throughout. The old private baseline, hold, pending publication and last verified public bytes remain in place through capture and review. Acceptance archives the previous private state, operations record and staged public bytes in the same SQLite transaction that installs the replacement. The last verified public bytes remain the predecessor until a separate, verified delivery completes.

1. **Establish authority and exclusive ownership.** Obtain owner authorization to run the reviewed release on the designated Windows collector. Pin the clean release SHA, use the existing authoritative local NTFS ledger and account, verify UTC clock and reconcile external activity with the ledger. Disable future starts, let any active task settle, and confirm that all other clients on the account remain paused. Local locking coordinates processes on the same ledger. The owner must establish exclusivity across other ledgers, hosts and older releases. Review the existing schedule, status and verified public bytes with section 1 and `verify-publication`. Obtain separate authorization for credential readiness in the existing authorized principal. The replacement commands never print credential values.
2. **Verify a protected, quiescent backup.** With the collector stopped, copy the entire protected ledger tree to a separately protected destination using the approved NTFS backup method that preserves owner and DACL. Include the database and persistent journal, operation state, staged files, receipts, partial and complete captures, and publication records. Reject reparse points. Compare sorted sets of relative path, length and SHA-256 on source and copy, and verify owner/DACL and no access inheritance broadening. Open the copy read-only and run `PRAGMA integrity_check` (exact result `ok`), `PRAGMA user_version` (1), `SELECT count(*)` on `attempts`, `calls` and `responses`, and compare counts with the singleton `state.document` counters. Compare the accepted watermark, active/hold values, pending operations record and verified publication manifest with the source. Repeat the file digest manifest after the read-only checks. A backup is evidence of preflight state. After any reservation, preserve current accounting and reconcile it before considering restoration from any copy.
3. **Check capacity and timing before consuming any attempt.** Confirm the actual host has measured Windows memory, commit and disk headroom for a representative completed rehearsal on the pinned runtime. [Windows rehearsal results](NOTAM_REPLACEMENT_REHEARSAL.md) describe the synthetic coverage and limits. Check available physical memory, system commit headroom and free disk immediately before each capture and acceptance. Code requires free space of at least 1 GiB plus twice the current DB size for the Initial Load, 769 MiB plus twice the current DB size for each delta, and twice the current DB size at acceptance. At a 1.73 GiB database those floors are about 4.46 GiB, 4.21 GiB and 3.46 GiB respectively. In addition allow for the verified backup, other host workload, NTFS/SQLite allocations, the archived baseline, publication staging and Git scratch. Apply the larger measured requirement with operational margin. Schedule operator availability for both three-minute waits, evidence review, acceptance and delivery before the replacement window closes. Do not weaken limits or resource guards.

Use a pinned release on the owner-approved host. Set the variables using section 1 and keep the approvals with the protected operation record. Review these two independent options for an expired **accepted** pending publication with open quarantine. Supply each applicable, separately authorized option before the subcommand throughout the replacement.

- `--archive-expired-pending` requires an accepted normal recurring delta, an expired cursor **and** expired freshness window, the original bound policy and approval, matching request and response times, and exact agreement between projection, manifest and private staging. Older receipts may predate retained-response checksums. Verify the retained evidence privately. An unaccepted cycle, manual recovery, absent or changed stage, ledger hold, active reservation or unexpected Git/Pages predecessor blocks this path. Preserve the original pending stage. Never deliver it as part of replacement.
- `--isolate-revision-conflicts` is required to carry an open quarantine. Compare `prior_quarantine` counts, digest and affected airports to the protected evidence. Each held GeoJSON original must match a retained response. A missing identity, later revision or matching Initial Load record leaves the identity withheld. Verify the retained receipt and accepted capture digest for prior held Initial Loads. When an Initial Load location and linked airport disagree, both literal C070 airports must carry incomplete warnings. Review new conflicts and warning airports after reconciliation. This option grants no disposition authority.

```powershell
$Release = Read-Host 'Reviewed clean release commit SHA'
$Replace = @('-E', '-s', '-B', 'scripts/notam/nms_baseline_replacement.py', '--store', $Ledger,
             '--account', 'FAA_NMS_PRODUCTION', '--release-commit', $Release)
# Only for the reviewed expired accepted stage with open quarantine described above.
$Replace += @('--archive-expired-pending', '--isolate-revision-conflicts')
```

For the legacy unaccepted conflict path omit the archive option. For the historical three-pair compatibility path omit both options. Never mix approvals across these paths or use a rehearsal digest in production.

4. **Review, approve and execute each capture separately.** Perform the following sequence three times, first with `$Phase = 'initial'`, then `overlap`, then `catch-up`. Verify that each review binds the approved release, account/physical ledger, current accounting and predecessor. The first delta lower bound is the Initial Load start floored to seconds minus one second. The catch-up lower bound is the overlapping delta data-call reservation time floored to seconds minus one second. The next capture review validates the previous evidence and binds the candidate digest so an invalid Initial Load or conflicting overlap blocks the following request. Review the UTC times, response bytes, SHA-256, receipts and remaining window. Only the reviewed legacy `CONFLICT` with an accounted failed delta, retained response and matching unaccepted recurring publication can be passed while a hold exists. The hold remains in place.

```powershell
$Review = & $Python @Replace review-capture $Phase | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Replacement capture review failed' }
$Review | ConvertTo-Json -Depth 10
$Approved = Read-Host 'Owner-approved SHA-256 for this capture and confirmed external account history'
if ($Approved -cne $Review.approval_sha256) { throw 'Approval differs from reviewed capture' }
$Receipt = & $Python @Replace capture $Phase --approve $Approved --external-history-attested | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Replacement capture failed. Stop and review accounting.' }
$Receipt | ConvertTo-Json -Depth 10
```

| Phase | Primary attempts | HTTP calls on success |
| --- | ---: | --- |
| Initial Load | 1 bulk | 1 OAuth POST and 1 all-classification GET with `allowRedirect=false`. A valid same-host continuation uses 1 additional authenticated content GET under this reservation and the five-minute path limit. |
| Overlap | 1 delta | 1 OAuth POST and 1 unfiltered global GeoJSON GET. |
| Catch-up | 1 delta | 1 OAuth POST and 1 unfiltered global GeoJSON GET. |
| **Total before activation** | **3** | **6, or 7 with content continuation.** Review, acceptance and publication use zero FAA calls. |

The account gate is one primary attempt per elapsed three minutes and one bulk attempt per elapsed 24 hours. The code uses the later of reservation and last recorded I/O. Failed and uncertain attempts remain charged. Reserve every call before I/O. No retry, redirect, automatic Initial Load or automatic recovery is involved. Capture and acceptance all finish inside the Initial Load's replay window. The accepted watermark comes from the catch-up GET reservation time floored to seconds minus one second. The public retrieval time comes from the catch-up receipt.

5. **Review and atomically accept.** Read the evidence digests, reconciliation audits, candidate SHA-256, watermark and projected manifest. Obtain separate owner approval bound to the exact review timestamp. Review-only can be repeated before approval. Preserve the approval and returned receipt. If the process exits during acceptance, check SQLite and retry the identical approved command after authorized journal recovery if required. If the receipt already committed, the command returns `ALREADY_ACCEPTED` without another acceptance or FAA call.

```powershell
$Accept = & $Python @Replace review-acceptance | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Replacement acceptance review failed' }
$Accept | ConvertTo-Json -Depth 12
$Approved = Read-Host 'Owner-approved acceptance SHA-256'
if ($Approved -cne $Accept.approval_sha256) { throw 'Approval differs from reviewed acceptance' }
& $Python @Replace accept --reviewed-utc $Accept.reviewed_utc --approve $Approved --external-history-attested
if ($LASTEXITCODE -ne 0) { throw 'Acceptance was not confirmed' }
& $Python @Nms status
```

Verify the new watermark and accepted retrieval time, exact historical attempts, calls, retained response hashes and accounting totals. Confirm `archive_expired_pending` matches the old manifest when applicable. Compare `prior_quarantine` to `quarantined_identities` and `incomplete_airports`, including every prior affected airport. Confirm no held identity appears publicly. Acceptance rechecks the expired stage and operations record before commit as well as the Initial Load deadline. In the protected ledger, `baseline_replacement_archive` records `approval`, `prior_state`, `prior_operations`, `prior_stage`, `accepted` and later `publication`. Compare the archived bytes with the frozen evidence. `baseline_replacement_captures` retains each reservation binding, approval and any approved interruption disposition. Keep both baselines and all raw evidence private.

#### SPA-155 compatibility for the three retained captures

This procedure applies to the completed Initial Load, overlap and catch-up captured under `d04c6b95ab72cd4bda39661567c06352ca09813b`. The 24-hour replacement window ends at `2026-12-06T16:57:56Z` (10:57:56 a.m. CST on December 6). Keep the designated collector disabled. Use the exact clean corrected release authorized by the owner and set `$Replace` with that release. The installed collector release remains a separate rollout decision.

From the independently reviewed protected evidence, prepare a JSON array of the three distinct lowercase SHA-256 pair digests. Each digest covers the canonical JSON encoding used by `nms_refresh.encode` of `[overlap original GeoJSON feature, catch-up original GeoJSON feature]`. Keep the file in an owner-protected directory outside every checkout. Use the existing private-storage controls for the directory and file. Keep the originals, pair digests, receipts, and approvals in protected evidence. The Initial Load and overlap still reconcile strictly. Catch-up requires all three pairs and stops on any missing, changed, additional or C070 conflict. Both originals are preserved in the private conflict archive with their capture times and source representations. The public projection excludes those conflicts.

```powershell
$PairsFile = Read-Host 'Absolute path to the protected reviewed pair digest file'
$PairsArgs = @('--reviewed-pairs-file', $PairsFile)
$Compatibility = & $Python @Replace review-compatibility @PairsArgs | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'SPA-155 compatibility review failed' }
```

Review the compatibility output privately with the owner. It binds both releases, the physical ledger and account, all three original capture approvals and receipt and response hashes, current accounting and ledger digest, the three pair digests, the predecessor and staging evidence, and the fixed deadline. Obtain explicit owner authorization for that compatibility digest and the corrected release. Compatibility review verifies the projection in memory and leaves the existing hold and request accounting intact.

```powershell
$ApprovedCompatibility = Read-Host 'Owner-approved SPA-155 compatibility SHA-256'
if ($ApprovedCompatibility -cne $Compatibility.approval_sha256) { throw 'Compatibility approval differs from review' }
$CompatibilityArgs = $PairsArgs + @('--approve-compatibility', $ApprovedCompatibility)
$Accept = & $Python @Replace review-acceptance @CompatibilityArgs | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Replacement acceptance review failed' }
```

Verify all 130 airport entries and compare the projected manifest and watermark with the offline proof. Obtain separate owner approval for this fresh acceptance digest and external-account attestation under step 5. The acceptance digest includes the compatibility evidence. If acceptance is authorized, use step 5's `accept` command with `@CompatibilityArgs` and the fresh acceptance review's exact timestamp and separate approval. Retain both approvals and the reviewed pairs for an identical retry following authorized journal recovery. SQLite atomically archives the predecessor and installs the candidate. The original capture release, receipts and reservation records retain their provenance. A retry after commit can return the existing receipt. An uncommitted acceptance must pass the original deadline check again. If evidence changes or the window expires, stop with the scheduled collector disabled. Publication and collector activation retain their separate approvals.

6. **Privately review and separately publish the exact replacement.** Use the approved freshness interval (currently two hours for the hourly policy) and check all 130 C070 airport entries, UTC retrieval evidence, warnings, provenance, original representations, privacy exclusions and SCAN. `stage-publication` saves exact private bytes and `serve-publication` provides the existing loopback review UI. Review the deployment destination and independently verify the repository and public predecessor's byte count and SHA-256 before approving. After release, verify the snapshot-only change in Git history and the successful Pages deployment of a source commit containing those exact bytes. A retry may verify a newer source commit that retains the same snapshot. Independently check public retrieval UTC, bytes and SHA-256 in the dashboard's source. The launcher requires both Git source and public bytes to match the exact manifest. If publishing fails after acceptance, preserve the approved pending record and retry `publish` with the original digest and same freshness argument. It makes no FAA requests and will verify exact bytes already pushed. Keep the last verified manifest authoritative until verification succeeds.

```powershell
$Freshness = 2
$Publish = & $Python @Replace review-publication --freshness-hours $Freshness | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Replacement publication review failed' }
$Publish | ConvertTo-Json -Depth 12
& $Python @Replace stage-publication --freshness-hours $Freshness --sha256 $Publish.manifest.sha256
if ($LASTEXITCODE -ne 0) { throw 'Private staging failed' }
# Optional private browser review, then close the loopback server before publishing.
# & $Python @Replace serve-publication --freshness-hours $Freshness --sha256 $Publish.manifest.sha256
$Approved = Read-Host 'Owner-approved replacement publication SHA-256'
if ($Approved -cne $Publish.approval_sha256) { throw 'Approval differs from reviewed publication' }
& $Python @Replace publish --freshness-hours $Freshness --approve $Approved
if ($LASTEXITCODE -ne 0) { throw 'Exact public delivery is unverified' }
& $Python @Nms verify-publication
```

7. **Require separate collector activation.** Confirm the accepted cursor is still inside lookback with margin for the approved cadence, the archived replacement publication is verified, and both pending publication and active reservation are absent. Obtain an owner-approved fresh standing digest bound to the new verified SHA-256 anchor, host/account/path, pinned release, interval, freshness, and the already approved conflict flag. Follow sections 7 and 8 to review and install the disabled configuration and obtain separate approval before enabling that task. Observe the first naturally eligible cycle through exact public verification. If continuity expires again or publication remains unverified, leave the task disabled.

**Stop and preserve evidence** on an unexpected or failed request, resource guard, unknown external history, active or uncertain reservation, clock rollback, missing approval, changed release/account/predecessor/evidence/digest, expiry, conflict or invalid candidate, stage/manifest mismatch, unexpected counts, or persistence uncertainty. If a replacement capture is interrupted, confirm no collector is running and use the read-only `review-interruption`. Once the owner verifies external history and approves the exact digest, run `account-interruption --attempt <reviewed attempt> --approve <owner SHA-256> --external-history-attested`. A fully retained, verified receipt may be finalized offline. Without a complete receipt the uncertain attempt remains `FAILED_ACCOUNTED` with all retained evidence. The command is idempotent for that approval. Any further acquisition requires a separate review and approval, and existing time gates still apply. Make no production request until the rehearsal, production resource preflight and approvals are recorded.

## 10. Operational acceptance

Record the approved code commit, reservation/call outcomes, accepted watermark, contents review, exact initial manifest, successful Pages deployment, public bytes and dashboard checks. Verify the same Windows runtime can resume across sign-out, reboot and an interrupted network connection without duplicate provider attempts or loss of accepted state. Verify the live browser's source, retrieval time, coverage, freshness and SCAN. For SPA-176 require 72 hours of successful unattended hourly acquisition and verified publication. Track database, journal, backup, public snapshot and resource headroom throughout. Keep SPA-18 and SPA-176 In Progress until their operational checks have actual evidence. An offline rehearsal, code merge or Pages deployment alone cannot establish acceptance.
