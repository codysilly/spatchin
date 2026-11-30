# External NOTAM collector migration (draft)

[SPA-141](https://linear.app/codesilly/issue/SPA-141). Research and offline preparation only. This document does not authorize provisioning, private data transfer, credentials, service activation, provider requests, publication changes or costs. Keep the Windows collector active until separately authorized cutover.

## Host candidate and sizing

Use a US-based Ubuntu 24.04 LTS x86-64 VM with persistent local disk. Candidate: DigitalOcean Basic 1 GiB/25 GiB ($6/month; daily image backups +30%); AWS Lightsail 1 GB/40 GB ($7/month) is an alternative. Measure the actual private ledger size and growth, retained evidence, Git scratch space, snapshot size, peak memory and run duration before selection. Current acquisition requires at least 769 MiB plus twice the SQLite file size free and supports a response up to 256 MiB. Do not assume that 1 GiB RAM or 25 GiB disk is sufficient. Include OS/security updates, temporary copies, future history, backups, Git transfer and all taxes/overages. No purchase authorized.

## Source contract

Reviewed production release: `498ba7ae9914c50ec6c3cb7057ad02963dc6d6a5`. See [existing operator runbook](NOTAM_OPERATIONS.md) and `scripts/notam/nms_operations.py`. Reverify actual installed release and source before execution. Pin a clean checkout; no unattended update. Retain logical account, existing Python runtime contract, one-hour acquisition, two-hour freshness, 15-minute eligibility checks, 24-hour lookback, zero automatic provider retries, private non-C070 conflict preservation and exact Pages digest verification. No Initial Load or new provider request path.

The operation approval is bound to the absolute store path and account. A Windows approval is not a Linux approval. The Windows `task-config` output uses Windows command-line quoting; do not use it as POSIX shell syntax. The Linux process must use an explicit argument vector equivalent to:

```text
python3 -E -s -B scripts/notam/nms_operations.py
  --store ABSOLUTE_PROTECTED_LEDGER_PATH
  --account FAA_NMS_PRODUCTION
  cycle --release-commit REVIEWED_COMMIT
  --interval-hours 1 --freshness-hours 2
  --initial-sha256 REVIEWED_STANDING_ANCHOR
  --approve NEW_OWNER_APPROVED_DIGEST
  --external-history-attested
  --preserve-non-c070-conflicts
```

This is a specification, not an executable command. External-history attestation requires evidence of exclusive collector ownership; do not hardcode it in an unapproved launcher.

## Linux scheduler specification

Proposed timer (not installed or enabled):

```ini
[Unit]
Description=Spatchin NMS eligibility check

[Timer]
OnCalendar=*-*-* *:00/15:00 UTC
AccuracySec=1s
Persistent=false
Unit=spatchin-nms-production.service

[Install]
WantedBy=timers.target
```

Use a single Type=oneshot service, dedicated unprivileged ledger owner, explicit absolute interpreter and checkout paths, UMask=0077, no automatic restart, and the existing 45-minute execution ceiling. A missed tick is not a backlog of requests. The next scheduled tick checks the existing ledger and cadence. Use a fail-closed owner-controlled activation gate in addition to disabled timer state. Validate systemd service syntax and reboot behavior with a synthetic executable and no credentials. The calendar expression was checked with systemd-analyze 257 in a Linux x86-64 sandbox; the actual service and Ubuntu host have not been tested.

Use root-protected systemd credentials (or equivalent approved secret storage), then inject FAA environment variables into the collector process only, in accordance with the existing Python interface. Never put secrets in unit text, command arguments, Git or logs. Verify noninteractive Git authentication with the actual publisher, which strips GIT_* and FAA_* environment variables from Git subprocesses. Select the least-privilege repository-scoped Git write credential with owner authorization. Test the actual restricted service identity, Git temporary checkout, network/TLS, filesystem durability, and any sandbox directives together. No service, credential, SSH or firewall configuration has been applied.

## Offline rehearsal

Use only a synthetic store. Build a consistent PERSIST rollback-journal SQLite fixture and operations state with retained evidence. Quiesce it, copy the entire tree, restore file and directory ownership and modes (0700 directories, 0600 files, no links for the protected storage contract), and compare relative paths, file sizes and SHA-256 hashes. Check SQLite integrity with a read-only open; a hot journal or uncertain attempt is a hold, not a reason to discard the journal. Verify exact logical account, attempt and call counts, last accepted watermark, retained conflicts, pending state and last verified publication digest. Check the new standing approval, including unchanged policy and anchor, and demonstrate that the old approval fails. Test duplicate starts, wrong path/commit, missing or tampered file, interrupted attempt, expired lookback, pending publication, reboot and network outage. Use the repository's offline tests and a synthetic service; no aviation provider or live Git push. Record exact head, OS, results and resource usage.

## Authorized cutover (not approved)

1. Prepare the external host with the timer disabled and activation gate closed. Complete offline qualification and review the existing FAA access terms and data-hosting restrictions. Confirm GitHub and FAA account compatibility without calling FAA; any live confirmation is separately authorized.
2. Schedule the transfer immediately after a successful Windows cycle. Verify exact public digest. Disable future Windows task starts; allow the running cycle to settle. Confirm no other collector or unresolved attempt/pending publication. Record UTC times and continuity deadline.
3. Create a quiescent final backup of the complete protected store, including SQLite, rollback journal, operations.json, retained private evidence and receipts. Preserve the Windows original. Use an encrypted transfer to the authorized external host, verify the full tree and permissions, and compare the source and target logical state. Do not reset account history or the watermark.
4. Review the target standing digest with the existing flags. Obtain explicit owner authorization for activation and confirm continuity and freshness margins. If the handoff cannot finish safely before the lookback deadline, stop. Do not use Initial Load.
5. Start only the target collector. Verify one eligible acquisition, the existing ledger reservations and resulting exact public snapshot digest. Inspect Pages and dashboard. Leave Windows disabled.
6. Observe the proposed 72-hour hosted qualification; record scheduled ticks, eligible cycles, failures, public age, resource use, and alert delivery. Test disruptive cases offline before any live drill.

## Rollback and backups

The local lock does not coordinate across hosts. Never allow two production collectors to run. Do not automatically fail over or enable a standby.

After the target can make requests, the old Windows backup is no longer authoritative. Disable target starts, allow any active cycle to settle, verify exclusivity, transfer the latest complete protected ledger back to Windows, verify counts, watermark, exact publication state and the correct standing approval. If the latest history is unavailable or uncertain, stop and review the hold. Never restore old request accounting and immediately collect. No automatic Initial Load.

Use encrypted transaction-consistent backups of the complete store and an independent restore drill. VM image backups are supplementary, not proof of current request history. Keep backups outside the public repository. Monitor public freshness without FAA calls, disk headroom, failures and billing. Alert before the two-hour freshness limit and well before the 24-hour continuity limit. Do not delete private history or change retention without approval.

## Evidence and remaining work

Main at preparation start: `708fd34bc4656dc1fa0cc6b723d94fd5325ab764`. The installed release and current repository instructions were inspected. Current workflow files were reviewed for push and PR triggers: no explicit push trigger was identified; a documentation PR can trigger frontend offline CI, and account-specific billing headroom has not been verified. Keep this work on an isolated branch pending qualification. No production system or application version was changed. SPA-125 publication research is independent.
