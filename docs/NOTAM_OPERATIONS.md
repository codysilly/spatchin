# Spatchin v0.9 NOTAM operations

[SPA-18](https://linear.app/codesilly/issue/SPA-18/coordinate-refreshes-and-request-budgets) uses one Windows collector, the existing `FAA_NMS_PRODUCTION` ledger, and the current GitHub Pages source. Run these commands from the reviewed Spatchin checkout on the ledger owner's Windows account. Owner approval for each mutating operation is tracked separately. A printed digest identifies the operation to approve.

## 1. Read-only preflight

```powershell
$Python = (Get-Command python.exe -ErrorAction Stop).Source
$Ledger = Join-Path $env:LOCALAPPDATA 'Spatchin\private-faa\ledger'
$Nms = @('-E', '-s', '-B', 'scripts/notam/nms_operations.py', '--store', $Ledger, '--account', 'FAA_NMS_PRODUCTION')
$Task = 'Spatchin-NMS-Production'

git status --short --branch
git rev-parse HEAD
& $Python @Nms status
Get-ScheduledTask -TaskName $Task -ErrorAction SilentlyContinue | Select-Object TaskName, State
```

Compare the installed commit against the reviewed release. Review the clock, latest accounted attempt, three-minute interval, active reservation, recovery state, watermark, and other clients. Confirm directly that all other clients using this logical account remain paused and account for any activity outside this ledger. Report any unknown accounting to the owner. Keep credentials out of the outputs. The preflight does not check credential presence.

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

Both recovery commands make zero FAA requests. A publication retry uses the same approved bytes and original pending cycle. Obtain a fresh standing approval for the new pinned release before updating the existing disabled launcher. Confirm its original principal, protected credential handling, schedule and two-hour freshness before separately authorized activation.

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
$Standing = & $Python @Nms review-standing --release-commit $Release --interval-hours 1 --freshness-hours 2 | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Standing review failed' }
$Standing | ConvertTo-Json -Depth 8
```

Use a clean, pinned checkout and the same Windows identity that owns the ledger. Task Scheduler password logon can run after sign-out and reboot if this account has batch-logon rights, access to the protected NTFS store, and an authorized provider environment and Git credential helper in its noninteractive session. S4U and an interactive terminal's process-local variables cannot establish this. The assignment did not test the designated account's unattended credentials, task registration, reboot, sign-out or reconnection. Validate these in the authorized activation window. Leave the task disabled if a different principal, credential storage or permissions would be needed. Keep the pinned checkout available and obtain a new standing digest for upgrades. [Windows task logon methods](https://learn.microsoft.com/en-us/windows/win32/taskschd/principal-logontype)

Each published candidate adds a potential Git revision, including when the contents are unchanged and new retrieval evidence advances. Use the candidate review's raw and compressed byte counts to estimate retention. At one hour, annual raw snapshot volume is about `8,760 × manifest.bytes`; estimate full compressed blobs with `8,760 × compressed_snapshot_bytes` and measure actual Git pack growth with `git count-objects -vH` over time. Git packing can reduce the latter. Compare with the recommended 1 GB Pages source limit, 1 GB site limit, 10 builds per hour and 100 GB per month of Pages bandwidth. Include existing weather traffic. This operator refuses snapshots beyond 50 MiB. Track disk usage as private versions and provider responses accumulate. An architecture change, history rewrite, or retention-policy change requires separate authorization. [GitHub Pages limits](https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits) · [GitHub large-file guidance](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github)

### Optional private revision-conflict preservation

The default standing policy keeps manual conflict recovery. To request automatic private preservation, add `--preserve-non-c070-conflicts` to both `review-standing` and `task-config`. The generated cycle arguments contain the same flag. The flag changes the standing approval digest; obtain owner approval for that digest and the pinned release before installation or activation. Do not change the running task during development.

In an approved cycle, different GeoJSON features with equal source identity and revision time can be retained privately if all variants have explicit location evidence, no C070 association and an unresolved (not invalid or conflicting) association status. A new conflict for a catalog identity, a C070 association for that identity in the same response, or a cross-format conflict still stops reconciliation. Exact replays of an already preserved off-catalog conflict can be ignored if a newer accepted catalog revision exists; a new variant cannot use that exception. Original features remain in the private candidate and response ledger; the private unresolved index is not an authoritative variant. Multiple pairs can be preserved in one response. Previously preserved variants are recognized without creating duplicate pairs, including legacy digest-bound recovery entries. New private pairs contain both originals. The delta audit counts new pairs only. No conflict originals enter the public catalog or reader snapshot.

The transaction and publication guards still apply. If any other reconciliation error occurs, acceptance stops without advancing the accepted watermark or publishing a partial candidate. Request accounting and the retained response remain intact. No extra provider requests, automatic retries, or changes to the acquisition interval, continuity window or freshness limit are introduced. The manual recovery procedure remains available.

## 8. Install disabled, then activate

Run this section after the owner has authorized the schedule and its credential handling. Use the collector owner's existing Windows logon. The credential input is local Task Scheduler registration, and the task's command contains no credential values.

```powershell
$ApprovedStanding = Read-Host 'Owner-approved recurring operation SHA-256'
if ($ApprovedStanding -cne $Standing.approval_sha256) { throw 'Digest differs from reviewed operation' }
$Config = & $Python @Nms task-config --release-commit $Release --interval-hours 1 --freshness-hours 2 --approve $ApprovedStanding | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Task configuration failed' }
if (Get-ScheduledTask -TaskName $Config.task_name -ErrorAction SilentlyContinue) { throw 'Task already exists' }
$TaskAction = New-ScheduledTaskAction -Execute $Config.executable -Argument $Config.arguments -WorkingDirectory $Config.working_directory
$Trigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(5)) -RepetitionInterval (New-TimeSpan -Minutes $Config.scheduler_tick_minutes)
$Settings = New-ScheduledTaskSettingsSet -Disable -StartWhenAvailable -RunOnlyIfNetworkAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 45)
$Owner = [Security.Principal.WindowsIdentity]::GetCurrent()
$Logon = Get-Credential -UserName $Owner.Name -Message 'Use the existing Windows collector account'
if (([Security.Principal.NTAccount]$Logon.UserName).Translate([Security.Principal.SecurityIdentifier]) -ne $Owner.User) { throw 'Task identity differs from ledger owner' }
try {
    Register-ScheduledTask -TaskName $Config.task_name -Action $TaskAction -Trigger $Trigger -Settings $Settings -User $Logon.UserName -Password ($Logon.GetNetworkCredential().Password) -RunLevel Limited | Out-Null
} finally {
    Remove-Variable Logon -ErrorAction SilentlyContinue
}
Get-ScheduledTask -TaskName $Task | Select-Object TaskName, State, @{Name='LogonType';Expression={$_.Principal.LogonType}}
```

Verify `Disabled`, password logon, the exact executable/working directory, the approved digest, and one task before enabling. Task Scheduler can skip ticks when offline. On reconnect it checks continuity and runs a single eligible cycle. Provider calls have no immediate retry. After acceptance, the publisher verifies the exact bytes; unresolved delivery prevents another acquisition.

```powershell
Enable-ScheduledTask -TaskName $Task
Get-ScheduledTaskInfo -TaskName $Task | Select-Object LastRunTime, LastTaskResult, NextRunTime
```

## 9. Status, stop, and recovery

```powershell
& $Python @Nms status
Get-ScheduledTask -TaskName $Task | Select-Object TaskName, State
Get-ScheduledTaskInfo -TaskName $Task | Select-Object LastRunTime, LastTaskResult, NextRunTime
Disable-ScheduledTask -TaskName $Task
```

Disable prevents new starts. Let a running task settle and inspect its status. Use `Stop-ScheduledTask -TaskName $Task` only if an immediate stop is necessary, and then inspect the durable reservation. If the task cannot start in its noninteractive environment, validate the exact principal and required credential presence under the authorized session. For network outages check Pages and continuity before resuming.

- **Initial publication pending**. Re-run `& $Python @Nms publish-initial --approve $ApprovedPublication` with the original digest. A moved branch is fetched again. Identical repository bytes skip the push and proceed to deployment verification.
- **Recurring publication pending after acceptance**. Run `& $Python @Nms recover-publication --approve $ApprovedStanding` for the existing pending cycle. It uses the accepted state and makes zero provider requests. If Pages reports failure for a source commit already present, investigate and rerun the existing authorized Pages deployment before repeating verification. Preserve the last confirmed digest.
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

If a hot SQLite rollback journal prevents a read-only open after a crash, confirm the protected path and process ownership, then run `& $Python @Nms recover-journal --confirm-sqlite-recovery` only with owner authorization. SQLite resolves its own transaction. Keep the ledger, journal, and attempts intact. The continuation window still governs every new delta.

### Candidate failure diagnostics

The launcher returns a fixed diagnostic on stderr and exits unsuccessfully. `status` reports `latest_attempt_status`, `latest_attempt_error`, the ledger hold and any pending publication. A reconciliation failure after the response was retained leaves the attempt `FAILED_ACCOUNTED`, keeps the last accepted watermark and snapshot, and blocks another acquisition if there is a ledger hold or pending cycle.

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

This plan is for a separate production authorization. Both the last accepted cursor and the hypothetical recovered cursor from the December 1 incident have expired. A retained-response recovery can resolve eligible historical evidence. Fresh continuity requires a new Initial Load and overlapping global delta under the [documented request contract](NOTAM_REFRESH.md#supplied-contract-used-without-provider-clarification).

1. **Resolve the cutover gate before consuming an allowance.** The capture commands stop on active reservations or ledger holds. Existing `promote_nms_baseline.py` refuses a ledger with an accepted baseline, and `publish-initial` is bound to first publication. Obtain a separately reviewed and authorized replacement procedure that preserves current accepted state until atomic cutover, accounts for the legacy hold and pending publication, and binds publication to the last verified bytes. Rehearse this procedure offline on a representative Windows ledger before making the first request.
2. **Preserve and reconcile accounting.** Quiesce the designated Windows collector and confirm all other account clients are paused. Verify the clean pinned release, owner identity, UTC clock, current account history and readiness of the existing credential environment in the authorized process. Create a protected, quiescent backup of the complete ledger tree, including SQLite, its persistent journal, operation state, receipts, raw responses, and publication evidence. Verify file digests, SQLite integrity, attempt/call/response counts, accepted watermark and verified public digest. Keep one authoritative physical ledger. Account for external activity and every failed or uncertain attempt before proceeding.
3. **Measure resource headroom before capture.** A representative synthetic resource test is required before the next live Initial Load because the full path has no measured successful peak on the production Windows runtime. Exercise capture, streaming decode and association, global-delta reconciliation, approval recomputation, SQLite acceptance, and publication staging with synthetic input sizes, counts, associations and revisions representative of the expected high end. Include a populated ledger, persistent journal and realistic Git scratch. Record wall time, process-tree working set and private committed memory, system commit and disk headroom, including the backup and transient write peaks. Leave margin for the existing workload and the 24-hour window. Existing guards require 1 GiB free for the opaque Initial Load capture, 769 MiB for the 256 MiB delta probe, and 769 MiB plus twice the SQLite database size for supervised production delta collection. Add space for the verified backup, ledger growth, staging and Git, and use the larger measured requirement. Keep the existing record and byte bounds.
4. **Capture and verify the Initial Load.** Separately approve the printed `operation_approval_digest` for `capture_initial_load.py`. Reserve one `bulk` attempt, then reserve and send one OAuth POST and one all-classification Initial Load GET with `allowRedirect=false`. If the control envelope supplies a valid same-host content path, reserve and send one authenticated content GET with the same bearer token before the five-minute path expiry. The content GET belongs to the bulk attempt. The account gate is one primary data pull per elapsed three minutes and one bulk pull per elapsed 24 hours, measured conservatively from the latest relevant reservation or I/O. Preserve the private receipt and check the capture's UTC times, bytes, SHA-256 and supported compressed AIXM/SOAP structure.
5. **Capture the overlapping global delta.** After the account-wide three-minute gate and while the query window still has time for OAuth and response completion, separately approve the `capture_global_delta.py` `operation_approval_digest` for the reviewed UTC lower bound. Use the Initial Load capture start floored to seconds minus one second. Reserve the delta attempt and its one OAuth POST and one unfiltered global GeoJSON GET. Verify the evidence pair and calculate the proposed cursor from the delta request start floored to seconds minus one second. The approved replacement procedure must bind the exact capture receipts and digests, ledger scope and accounting, candidate digest, proposed cursor and reviewed release. The existing first-baseline promotion digest documents the evidence gates. A replacement requires its own reviewed binding.
6. **Accept, catch up and verify publication.** After separately approved promotion of the replacement, the documented first-publication flow uses one supervised catch-up delta before publication. Budget its OAuth POST and global GET as a separate primary attempt with the same three-minute and 24-hour gates and approve its exact ledger- and watermark-bound digest. The planned sequence therefore budgets three primary attempts and six HTTP calls, or seven when the Initial Load uses its content path. Review the exact candidate privately across all 130 C070 airports and verify retrieval UTC, source and coverage/freshness display, complete original representations, privacy exclusions and file bytes/SHA-256. Obtain a separate publication approval bound to the exact manifest and current verified predecessor. Verify the deployed Git commit and Pages run, then independently compare public retrieval UTC, byte count and SHA-256 and check the dashboard. Review a fresh standing digest for the pinned release, account/path, verified anchor, cadence and conflict flag before any separately authorized activation.

Stop immediately on unverified history or external activity, active or unresolved reservations, clock rollback, expired lookback or content path, missing approval, release/account/digest mismatch, insufficient headroom, failed authentication or transport, unexpected response or conflict, persistence uncertainty, or a publication predecessor/byte mismatch. Keep all reservations, evidence and the last verified public snapshot. Reassess the remaining window and accounting before proposing any further request.

## 10. Operational acceptance

Record the approved code commit, reservation/call outcomes, accepted watermark, contents review, exact initial manifest, successful Pages deployment, public bytes and dashboard checks. Observe a scheduled hourly cycle through acquisition and deployment. Verify the same Windows runtime can resume across sign-out, reboot and an interrupted network connection without duplicate provider attempts or loss of accepted state. Verify the live browser's source, retrieval time, coverage, freshness and SCAN. Keep SPA-18 In Progress until these checks have actual evidence.
