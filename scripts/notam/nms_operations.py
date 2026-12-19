"""Operator entry point for one approved NMS delta and controlled Pages delivery."""

import argparse
import contextlib
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from uuid import uuid4
import zlib
from urllib.parse import parse_qs, urlsplit

if __name__ == "__main__":
    sys.dont_write_bytecode = True

from c070_notam_partition import load_versioned_registry
from capture_global_delta import MAX_RESPONSE_BYTES, STORAGE_REQUIRED_BYTES, TIMEOUT_SECONDS
from capture_storage import StorageError
from import_nms_history import HistoryImportError, strict_json
from nms_baseline_candidate import (
    CandidateError,
    production_state_values,
)
from nms_candidate_storage import MAX_CANDIDATE_BYTES, MAX_DELTA_CANDIDATE_BYTES
from nms_engine import (
    accepted_candidate,
    accepted_candidate_with_capacity,
    collect_engine,
    delta_provenance,
    prepare_delta,
)
from nms_http import HTTPAdapter
from nms_indexed_candidate import is_indexed
from nms_pages_delivery import MAX_PUBLIC_BYTES, PUBLIC_URL, REMOTE, PagesDelivery, sha256, verify
from nms_publication import PublicationError, build_candidate, retrieval_evidence
from nms_refresh import Store, encode, replacement_control
from nms_refresh_contract import (
    RefreshError,
    auth_request,
    delta_request,
    instant,
    resource_exhausted,
    stamp,
)
from promote_nms_baseline import ACCOUNTED_STATUSES


LEGACY = {
    "bytes": 35545,
    "sha256": "3822538864528a1083628d2b847660408a32547c42a76715dfb0b3a8275c04ed",
    "retrieved_utc": "2026-11-15T10:39:04.087408+00:00",
}
LOOKBACK = timedelta(hours=24)
MIN_INTERVAL = timedelta(minutes=3)
DESTINATION = {"repository": REMOTE, "branch": "main", "url": PUBLIC_URL}
EMPTY = {"schema": 1, "verified": None, "pending": None}
DELIVERY_ERRORS = frozenset(
    {
        "GIT_DELIVERY_FAILED",
        "GIT_PUBLICATION_RACE",
        "GIT_DESTINATION_CHANGED",
        "PUBLIC_VERIFICATION_UNAVAILABLE",
        "PUBLIC_DIGEST_MISMATCH",
        "PUBLIC_DEPLOYMENT_UNVERIFIED",
        "REPOSITORY_SNAPSHOT_TOO_LARGE",
        "PUBLIC_SNAPSHOT_SIZE_LIMIT",
        "OLDER_OR_CONFLICTING_SNAPSHOT",
        "PUBLICATION_SCOPE_MISMATCH",
        "PENDING_PUBLICATION_EXPIRED",
        "RECOVERY_PUBLICATION_MISMATCH",
    }
)


def enforce(condition, code):
    if not condition:
        raise PublicationError(code)


def digest(value):
    return sha256(encode(value))


def approved(value, expected):
    enforce(
        isinstance(value, str)
        and re.fullmatch("[0-9a-f]{64}", value)
        and hmac.compare_digest(value, expected),
        "APPROVAL_MISMATCH",
    )


class Operations:
    def __init__(self, store, *, clock, delivery=None, progress=lambda _message: None):
        self.store = store
        self.clock = clock
        self.progress = progress
        self.root = store.root / "production-operations"
        self.delivery = delivery or PagesDelivery(self.root)
        self.scope = digest([str(store.root.resolve()), store.account])

    def _private(self, path):
        self.store.storage.validate_location(path)
        self.store.storage.verify_private(path)

    def _write(self, path, body):
        temp = path.with_name(f".{path.name}.{uuid4().hex}.next")
        self.store.storage.private_write(temp, body)
        self.store.storage.replace(temp, path)

    def _save(self, state):
        self._write(self.root / "operations.json", encode(state))

    def state(self):
        self._private(self.store.root)
        self.store.storage.validate_location(self.root)
        if not self.root.exists():
            return dict(EMPTY)
        self._private(self.root)
        path = self.root / "operations.json"
        self.store.storage.validate_location(path)
        if not path.exists():
            return dict(EMPTY)
        self._private(path)
        with path.open("rb") as stream:
            result = json.loads(stream.read(16385))
        enforce(
            isinstance(result, dict) and result.keys() == EMPTY.keys() and result["schema"] == 1,
            "OPERATIONS_STATE_INVALID",
        )
        return result

    @contextlib.contextmanager
    def lock(self):
        self._private(self.store.root)
        if not self.root.exists():
            try:
                self.store.storage.create_attempt(self.root)
            except (FileExistsError, StorageError):
                if not self.root.exists():
                    raise
        self._private(self.root)
        path = self.root / "operation.lock"
        self.store.storage.validate_location(path)
        if not path.exists():
            try:
                self.store.storage.private_write(path, b"\0")
            except (FileExistsError, StorageError):
                if not path.exists():
                    raise
        self._private(path)
        with path.open("r+b") as stream:
            try:
                if os.name == "nt":
                    import msvcrt

                    msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl

                    fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                raise PublicationError("OPERATOR_BUSY") from None
            yield

    def _ledger(self):
        with self.store.review_connect() as db:
            db.execute("BEGIN")
            state = self.store.load(db)
            rows = self._attempts(db)
        return state, rows

    def _require_no_replacement(self):
        with self.store.review_connect() as db:
            control = replacement_control(db)
        enforce(control is None, "BASELINE_REPLACEMENT_IN_PROGRESS")

    @staticmethod
    def _attempt_rows(db):
        return db.execute("SELECT id,kind,reserved,last_io,status,error FROM attempts ORDER BY id")

    @staticmethod
    def _attempts(db):
        return list(Operations._attempt_rows(db))

    def _health(self, state, rows, now, db=None):
        if db is None and is_indexed(state):
            with self.store.review_connect() as reader:
                reader.execute("BEGIN")
                return self._health(state, rows, now, reader)
        candidate, capacity = accepted_candidate_with_capacity(state, db)
        watermark = state["watermark"]
        deadline = instant(watermark) + LOOKBACK
        ambiguous = interrupted = 0
        rollback = False
        recovery = state["active"] is not None or state["recovery"] is not None
        last_attempt = last_io = None
        for row in rows:
            at = instant(row[3])
            if last_io is None or at > last_io:
                last_attempt, last_io = row, at
            rollback |= instant(row[2]) > at
            recovery |= row[4] not in ACCOUNTED_STATUSES or row[1] not in (
                "bulk",
                "delta",
                "other-data",
            )
            ambiguous += row[4] == "IMPORTED_UNCERTAIN"
            interrupted += row[5] == "INTERRUPTED_UNCERTAIN"
        last_error = last_attempt[5] if last_attempt else None
        if last_error is not None and last_error not in (
            "INTERRUPTED_UNCERTAIN",
            "IMPORTED_UNCERTAINTY",
        ):
            last_error = str(RefreshError(last_error))
        blockers = []
        if (
            rollback
            or max(
                instant(state["history_complete_through"]),
                instant(retrieval_evidence(candidate)),
                last_io or now,
            )
            > now
        ):
            blockers.append("CLOCK_ROLLBACK")
        if now > deadline:
            blockers.append("DELTA_GAP")
        if recovery:
            blockers.append("RECOVERY_REQUIRED")
        not_before = last_io + MIN_INTERVAL if last_io is not None else now
        if now < not_before:
            blockers.append("BUDGET_WAIT")
        return {
            "watermark": watermark,
            "retrieved_utc": retrieval_evidence(candidate),
            "lookback_expires_utc": stamp(deadline),
            "next_ledger_delta_utc": stamp(not_before),
            "coverage": "UNKNOWN",
            "catalog_records": len(candidate["catalog"]),
            "accounted_attempts": state["attempt_count"],
            "accounted_calls": state["call_count"],
            "retained_responses": state["response_count"],
            "imported_uncertain_attempts": ambiguous,
            "interrupted_uncertain_attempts": interrupted,
            "history_complete_through_utc": state["history_complete_through"],
            "latest_accounted_utc": last_attempt[3] if last_attempt else None,
            "latest_attempt_status": last_attempt[4] if last_attempt else None,
            "latest_attempt_error": last_error,
            "last_production_delta": state.get("last_production_delta"),
            "active_attempt": state["active"],
            "ledger_recovery": state["recovery"],
            "blockers": blockers,
            "capacity": capacity,
        }

    def _storage_capacity(self, state=None):
        try:
            database = (self.store.root / "account.sqlite3").stat().st_size
            indexed = state is not None and is_indexed(state)
            if indexed:
                # Response/accounting, new rows and rollback, plus publication scratch.
                required = (
                    STORAGE_REQUIRED_BYTES
                    + 2 * MAX_DELTA_CANDIDATE_BYTES
                    + 4 * MAX_PUBLIC_BYTES
                    + 4 * len(state["published_b64"])
                )
            else:
                required = STORAGE_REQUIRED_BYTES + 2 * database
            free = shutil.disk_usage(self.store.root).free
        except OSError:
            return {"storage_required_bytes": None, "storage_ready": False}
        result = {"storage_required_bytes": required, "storage_ready": free >= required}
        if not indexed:
            return result
        return {
            **result,
            "storage_available_bytes": free,
            "database_bytes": database,
            "storage_warning": "PRIVATE_STORAGE_APPROACHING_LIMIT"
            if 4 * free < 5 * required
            else None,
        }

    def status(self):
        with self.store.review_connect() as db:
            db.execute("BEGIN")
            state = self.store.load(db)
            try:
                health = self._health(state, self._attempt_rows(db), self.clock(), db)
            except (CandidateError, PublicationError) as error:
                failure = error
            else:
                failure = None
        if failure is not None:
            raise failure
        health["capacity"].update(self._storage_capacity(state))
        operations = self.state()
        pending = operations["pending"] or {}
        manifest = pending.get("manifest") or operations["verified"]
        if manifest:
            size = manifest["bytes"]
            health["capacity"].update(
                public_snapshot_bytes=size,
                public_snapshot_limit_bytes=MAX_PUBLIC_BYTES,
                public_snapshot_remaining_bytes=MAX_PUBLIC_BYTES - size,
                public_snapshot_warning="PUBLIC_SNAPSHOT_APPROACHING_LIMIT"
                if 5 * size >= 4 * MAX_PUBLIC_BYTES
                else None,
            )
        return {"status": "READ_ONLY", **health, "publication": operations}

    def _delta_health(self, state, rows, now, db=None):
        # Stream the exact approval encoding of [rows, call_count, response_count].
        ledger = hashlib.sha256(b"[[")

        def bound_rows():
            for index, row in enumerate(rows):
                if index:
                    ledger.update(b",")
                ledger.update(encode(row))
                yield row

        health = self._health(state, bound_rows(), now, db)
        ledger.update(b"]," + encode([state["call_count"], state["response_count"]])[1:])
        return health, ledger.hexdigest()

    def _delta_binding(self, state, rows, now, watermark, db=None):
        health, ledger_sha = self._delta_health(state, rows, now, db)
        return self._bind_delta(state, health, ledger_sha, watermark)

    def _bind_delta(self, state, health, ledger_sha, watermark):
        for code in health["blockers"]:
            raise RefreshError(code)
        enforce(instant(health["watermark"]) == instant(watermark), "APPROVED_WATERMARK_CHANGED")
        binding = {
            "operation": "ONE_GLOBAL_NMS_DELTA_V1",
            "store_account_sha256": self.scope,
            "watermark": health["watermark"],
            "lookback_expires_utc": health["lookback_expires_utc"],
            "ledger_sha256": ledger_sha,
            "history_complete_through_utc": state["history_complete_through"],
            "accepted_state_sha256": sha256(state["production_candidate_b64"].encode()),
            "external_account_attestation_required": True,
        }
        return {**binding, "approval_sha256": digest(binding)}

    def review_delta(self, watermark):
        enforce(self.state() == EMPTY, "PRODUCTION_PUBLICATION_ALREADY_STARTED")
        state, rows = self._ledger()
        return self._delta_binding(state, rows, self.clock(), watermark)

    @staticmethod
    def _project(candidate, stale_after_hours):
        snapshot, manifest, body = build_candidate(
            candidate,
            load_versioned_registry(),
            generated_utc=retrieval_evidence(candidate),
            stale_after_hours=stale_after_hours,
        )
        enforce(0 < len(body) <= MAX_PUBLIC_BYTES, "PUBLIC_SNAPSHOT_SIZE_LIMIT")
        return snapshot, manifest, body

    def _collect(
        self,
        *,
        credentials,
        transport,
        guard,
        freshness=None,
        preserve_non_c070_conflicts=False,
        isolate_revision_conflicts=False,
    ):
        auth_request(credentials)

        def check_reservation(db, state, now):
            if not self._storage_capacity(state)["storage_ready"]:
                raise RefreshError("PRIVATE_STORAGE_CAPACITY_UNAVAILABLE")
            return guard(db, state, now)

        return collect_engine(
            self.store,
            mode="delta",
            clock=self.clock,
            transport=transport,
            credentials=credentials,
            max_bytes=MAX_RESPONSE_BYTES,
            validate_reservation=check_reservation,
            validate_candidate=lambda candidate: self._project(candidate, freshness),
            preserve_non_c070_conflicts=preserve_non_c070_conflicts,
            isolate_revision_conflicts=isolate_revision_conflicts,
            progress=self.progress,
        )

    def catch_up(self, watermark, approval, *, attest, credentials, transport):
        enforce(attest, "EXTERNAL_ACCOUNT_ATTESTATION_REQUIRED")
        # Check the digest before even creating local operator files.
        approved(approval, self.review_delta(watermark)["approval_sha256"])
        with self.lock():
            enforce(self.state() == EMPTY, "PRODUCTION_PUBLICATION_ALREADY_STARTED")

            def guard(db, state, now):
                binding = self._delta_binding(state, self._attempts(db), now, watermark, db)
                approved(approval, binding["approval_sha256"])
                return approval

            return self._collect(credentials=credentials, transport=transport, guard=guard)

    def _retained_delta(self, db, state, attempt, response_sha, watermark):
        rows = self._attempts(db)
        enforce(
            sum(row[0] == attempt for row in rows) == 1
            and all(row[4] in ACCOUNTED_STATUSES for row in rows),
            "RECOVERY_ATTEMPT_MISMATCH",
        )
        row = next(row for row in rows if row[0] == attempt)
        _, kind, reserved, accounted, status, error = row
        enforce(
            kind == "delta"
            and status == "FAILED_ACCOUNTED"
            and error in ("CONFLICT", "CANDIDATE_SIZE_LIMIT"),
            "RECOVERY_ATTEMPT_MISMATCH",
        )
        calls = db.execute(
            "SELECT stage,at FROM calls WHERE attempt=? ORDER BY stage", (attempt,)
        ).fetchall()
        responses = db.execute(
            "SELECT stage,at,typeof(body),length(body) FROM responses WHERE attempt=?", (attempt,)
        ).fetchall()
        enforce(
            [stage for stage, _ in calls] == ["auth", "delta"]
            and len(responses) == 1
            and responses[0][0] == "delta"
            and responses[0][2] == "blob"
            and 0 < responses[0][3] <= MAX_RESPONSE_BYTES,
            "RECOVERY_RESPONSE_MISMATCH",
        )
        _, received, _, size = responses[0]
        (body,) = db.execute(
            "SELECT body FROM responses WHERE attempt=? AND stage='delta'", (attempt,)
        ).fetchone()
        approved(response_sha, sha256(body))
        auth, started = (instant(at) for _, at in calls)
        lower = instant(watermark)
        enforce(
            lower.microsecond == 0
            and lower
            < instant(reserved)
            <= auth
            <= started
            <= instant(received)
            <= instant(accounted)
            <= self.clock(),
            "RECOVERY_REQUEST_TIMING_MISMATCH",
        )
        request = delta_request(watermark, started)
        wire_lower = parse_qs(urlsplit(request.url).query)["lastUpdatedDate"][0]
        enforce(instant(wire_lower) == lower, "RECOVERY_REQUEST_TIMING_MISMATCH")
        evidence = {
            "store_account_sha256": self.scope,
            "attempt": attempt,
            "attempt_reserved_utc": reserved,
            "auth_reserved_utc": stamp(auth),
            "delta_reserved_utc": stamp(started),
            "requested_since_utc": wire_lower,
            "received_utc": received,
            "accounted_utc": accounted,
            "response_sha256": response_sha,
            "response_bytes": size,
        }
        if error == "CANDIDATE_SIZE_LIMIT":
            evidence["failure"] = error
        receipt = state.get("retained_delta_recovery")
        if receipt is not None and receipt["attempt"] == attempt:
            enforce(
                all(receipt[key] == value for key, value in evidence.items()),
                "RECOVERY_EVIDENCE_CHANGED",
            )
            return receipt, None
        enforce(
            state["active"] is None
            and state["recovery"] == error
            and state.get("production_active_attempt") is None
            and state.get("production_active_approval") is None
            and instant(state["watermark"]) == lower
            and all(other[0] == attempt or instant(other[3]) < instant(reserved) for other in rows),
            "RECOVERY_BASELINE_OR_HOLD_CHANGED",
        )
        counts = {name: state[f"{name}_count"] for name in ("attempt", "call", "response")}
        evidence.update(
            ledger_counts=counts,
            ledger_sha256=digest([rows, counts, state["history_complete_through"]]),
            accepted_state_sha256=sha256(state["production_candidate_b64"].encode()),
            accepted_snapshot_sha256=sha256(state["published_b64"].encode()),
        )
        return evidence, body

    def _retained_publication(self, state, ops, *, prior=None, db=None):
        if ops == EMPTY:
            return {}
        pending, verified = ops["pending"], ops["verified"]
        enforce(
            isinstance(verified, dict)
            and isinstance(pending, dict)
            and pending.keys() == {"kind", "prior_watermark", "approval", "policy"}
            and pending["kind"] == "recurring"
            and pending["prior_watermark"] == state["watermark"]
            and instant(verified["retrieved_utc"])
            == instant(
                retrieval_evidence(prior if prior is not None else accepted_candidate(state, db))
            ),
            "RECOVERY_PUBLICATION_MISMATCH",
        )
        policy = self._pending_policy(ops)
        return {
            "publication_state_sha256": digest(ops),
            "publication_freshness_hours": policy["freshness_hours"],
        }

    def _pending_policy(self, ops):
        pending = ops["pending"]
        policy = pending["policy"]
        enforce(
            isinstance(policy, dict)
            and type(policy.get("interval_hours")) is int
            and type(policy.get("freshness_hours")) is int
            and isinstance(policy.get("release_commit"), str),
            "RECOVERY_PUBLICATION_MISMATCH",
        )
        expected = self._standing(
            ops,
            policy["interval_hours"],
            policy["freshness_hours"],
            policy["release_commit"],
            preserve_non_c070_conflicts=policy.get("preserve_non_c070_conflicts") is True,
            isolate_revision_conflicts=policy.get("isolate_revision_conflicts") is True,
            resume_staged_publication=policy.get("resume_staged_publication") is True,
        )
        enforce(
            policy == expected
            and all(type(policy[key]) is type(value) for key, value in expected.items())
            and pending["approval"] == expected["approval_sha256"],
            "RECOVERY_PUBLICATION_MISMATCH",
        )
        return policy

    def accepted_stage(self, db, state, ops):
        """Verify an expired ordinary outbox for archival, including legacy receipts."""
        return self._accepted_delta(db, state, ops, staged=True, archive=True)

    def _accepted_delta(self, db, state, ops, *, staged, archive=False):
        pending = ops["pending"]
        mismatch = "RECOVERY_PUBLICATION_MISMATCH"
        required = {"kind", "prior_watermark", "approval", "policy"}
        if staged:
            required.add("manifest")
        enforce(
            isinstance(pending, dict)
            and pending.keys() - ({"first_delivery_failure"} if staged else set()) == required
            and pending["kind"] == "recurring"
            and state["recovery"] is None
            and state.get("production_active_attempt") is None
            and state.get("production_active_approval") is None
            and state.get("retained_delta_recovery", {}).get("watermark") != state["watermark"],
            mismatch,
        )
        policy = self._pending_policy(ops)
        receipt = state.get("last_production_delta")
        enforce(
            isinstance(receipt, dict)
            and receipt["approval_sha256"] == pending["approval"]
            and receipt["watermark"] == state["watermark"],
            mismatch,
        )
        candidate = accepted_candidate(state, db, view="publication")
        delta = candidate["delta_candidate"]
        attempt = receipt["attempt"]
        row = db.execute(
            "SELECT a.reserved,a.last_io,auth.at,c.at,r.at,length(r.body),r.rowid FROM attempts a"
            " JOIN calls auth ON auth.attempt=a.id AND auth.stage='auth'"
            " JOIN calls c ON c.attempt=a.id AND c.stage='delta'"
            " JOIN responses r ON r.attempt=a.id AND r.stage='delta' AND typeof(r.body)='blob'"
            " AND (SELECT count(*) FROM calls WHERE attempt=a.id)=2"
            " AND (SELECT count(*) FROM responses WHERE attempt=a.id)=1"
            " WHERE a.id=? AND a.kind='delta' AND a.status='ACCEPTED' AND a.error IS NULL",
            (attempt,),
        ).fetchone()
        enforce(row is not None, mismatch)
        reserved, accounted, auth, started, received, size, rowid = row
        enforce(
            0 < size <= MAX_RESPONSE_BYTES
            and instant(pending["prior_watermark"]) == instant(delta["requested_since_utc"])
            and instant(ops["verified"]["retrieved_utc"])
            < instant(reserved)
            <= instant(auth)
            <= instant(started)
            <= instant(received)
            == instant(accounted)
            <= self.clock()
            and instant(started) == instant(delta["request_started_utc"])
            and instant(started) - instant(pending["prior_watermark"]) <= LOOKBACK
            and instant(received) == instant(delta["received_utc"])
            and instant(state["watermark"])
            == instant(started).replace(microsecond=0) - timedelta(seconds=1)
            and instant(state["watermark"]) > instant(pending["prior_watermark"]),
            mismatch,
        )
        # Only the supervised archive can accept a pre-checksum receipt.
        if not archive or policy.get("resume_staged_publication") or "response_sha256" in receipt:
            checksum = hashlib.sha256()
            with db.blobopen("responses", "body", rowid, readonly=True) as response:
                while chunk := response.read(1024 * 1024):
                    checksum.update(chunk)
            enforce(checksum.hexdigest() == receipt.get("response_sha256"), mismatch)
        _, manifest, body = self._project(candidate, policy["freshness_hours"])
        if staged:
            enforce(pending["manifest"] == manifest, mismatch)
            self._verify_stage(body)
        return body, manifest

    def _verify_stage(self, body):
        path = self.root / "candidate.json"
        self._private(path)
        with path.open("rb") as stream:
            enforce(stream.read(MAX_PUBLIC_BYTES + 1) == body, "RECOVERY_PUBLICATION_MISMATCH")

    def _review_retained_delta(
        self, attempt, response_sha, watermark, preserve_pair, *, isolate=False
    ):
        enforce(not (isolate and preserve_pair), "INVALID_RECOVERY_POLICY")
        with self.store.review_connect() as db:
            db.execute("BEGIN")
            state = self.store.load(db)
            # Keep validation errors outside Store's connection error mapping.
            try:
                result = self._plan_retained_delta(
                    db,
                    state,
                    attempt,
                    response_sha,
                    watermark,
                    preserve_pair,
                    isolate,
                )
            except (CandidateError, PublicationError, RefreshError) as error:
                failure = error
            else:
                failure = None
        if failure is not None:
            raise failure
        return result

    def _plan_retained_delta(
        self, db, state, attempt, response_sha, watermark, preserve_pair, isolate
    ):
        evidence, body = self._retained_delta(db, state, attempt, response_sha, watermark)
        if body is None:
            enforce(
                evidence["preserve_unresolved_pair_sha256"] == preserve_pair,
                "RECOVERY_EVIDENCE_CHANGED",
            )
            enforce(
                evidence.get("isolate_revision_conflicts", False) == isolate,
                "RECOVERY_EVIDENCE_CHANGED",
            )
            return {**evidence, "status": "ALREADY_RECOVERED"}, None
        prior = accepted_candidate(state, db)
        publication = self._retained_publication(state, self.state(), prior=prior)
        if evidence.get("failure") == "CANDIDATE_SIZE_LIMIT":
            enforce(isolate and publication, "RECOVERY_PUBLICATION_MISMATCH")
        enforce(
            instant(retrieval_evidence(prior)) <= instant(evidence["attempt_reserved_utc"]),
            "RECOVERY_REQUEST_TIMING_MISMATCH",
        )
        previous_delta = prior.get("delta_candidate")
        if previous_delta is not None:
            enforce(
                instant(previous_delta["proposed_replay_cursor_utc"]) == instant(watermark),
                "RECOVERY_BASELINE_OR_HOLD_CHANGED",
            )
        try:
            payload = strict_json(body)
        except HistoryImportError:
            raise PublicationError("RECOVERY_RESPONSE_MISMATCH") from None
        try:
            candidate, indexed_delta = prepare_delta(
                db,
                state,
                prior,
                payload,
                requested_since_utc=evidence["requested_since_utc"],
                received_utc=evidence["received_utc"],
                request_started_utc=evidence["delta_reserved_utc"],
                max_bytes=MAX_DELTA_CANDIDATE_BYTES if publication else MAX_CANDIDATE_BYTES,
                preserve_unresolved_pair=preserve_pair,
                isolate_revision_conflicts=isolate,
                response_provenance=delta_provenance(db, body, evidence["received_utc"])
                if isolate or prior.get("revision_quarantine")
                else None,
            )
        except CandidateError as conflict:
            if preserve_pair is None and conflict.unresolved_pair_sha256 is not None:
                return {
                    **evidence,
                    "status": "OWNER_DECISION_REQUIRED",
                    "error": str(conflict),
                    "unresolved_pair_sha256": conflict.unresolved_pair_sha256,
                }, None
            raise
        enforce(instant(candidate["watermark"]) > instant(watermark), "RECOVERY_CURSOR_INVALID")
        snapshot, manifest, _ = self._project(
            candidate, publication.get("publication_freshness_hours")
        )
        enforce(len(snapshot["airports"]) == 130, "INVALID_C070_REGISTRY")
        del prior, payload, body
        values, _, capacity = production_state_values(
            candidate,
            generated_utc=evidence["received_utc"],
            indexed_storage=(indexed_delta.marker, indexed_delta.capacity)
            if indexed_delta
            else None,
        )
        binding = {
            "operation": "REPROCESS_RETAINED_NMS_DELTA_V1",
            **evidence,
            **({"recurring_publication": publication} if publication else {}),
            "preserve_unresolved_pair_sha256": preserve_pair,
            "candidate_sha256": sha256(values["production_candidate_b64"].encode()),
            "private_snapshot_sha256": sha256(values["published_b64"].encode()),
            "watermark": candidate["watermark"],
            "lookback_expires_utc": stamp(instant(candidate["watermark"]) + LOOKBACK),
            "catalog_records": len(candidate["catalog"]),
            "audit": candidate["delta_candidate"]["audit"],
            "manifest": manifest,
        }
        if isolate:
            binding.update(
                isolate_revision_conflicts=True,
                incomplete_airports=sorted(
                    code
                    for code, entry in snapshot["airports"].items()
                    if entry["completeness"] == "INCOMPLETE"
                ),
            )
        review = {
            **binding,
            "approval_sha256": digest(binding),
            "status": "REVIEW_ONLY",
            "capacity": capacity,
        }
        if isolate and publication:
            review["publication_approval_sha256"] = digest(
                [
                    "PUBLISH_ISOLATED_NMS_RECOVERY_V1",
                    review["approval_sha256"],
                    DESTINATION,
                    manifest,
                ]
            )
        return review, (values, indexed_delta)

    def review_retained_delta(
        self, attempt, response_sha, watermark, preserve_pair=None, *, isolate=False
    ):
        options = {"isolate": True} if isolate else {}
        review, _ = self._review_retained_delta(
            attempt, response_sha, watermark, preserve_pair, **options
        )
        return review

    def recover_retained_delta(
        self, attempt, response_sha, watermark, preserve_pair, approval, *, isolate=False
    ):
        self._require_no_replacement()
        options = {"isolate": True} if isolate else {}
        review, plan = self._review_retained_delta(
            attempt, response_sha, watermark, preserve_pair, **options
        )
        enforce(review["status"] != "OWNER_DECISION_REQUIRED", "OWNER_DECISION_REQUIRED")
        approved(approval, review["approval_sha256"])
        if plan is None:
            return review
        values, indexed_delta = plan
        receipt = {key: value for key, value in review.items() if key != "status"}
        result = None
        with self.lock(), self.store.connect() as db:
            try:
                with self.store.transaction(db):
                    enforce(replacement_control(db) is None, "BASELINE_REPLACEMENT_IN_PROGRESS")
                    state = self.store.load(db)
                    evidence, body = self._retained_delta(
                        db, state, attempt, response_sha, watermark
                    )
                    if body is None:
                        approved(approval, evidence["approval_sha256"])
                        return {**evidence, "status": "ALREADY_RECOVERED"}
                    publication = self._retained_publication(state, self.state(), db=db)
                    enforce(
                        all(review[key] == value for key, value in evidence.items())
                        and publication == review.get("recurring_publication", {}),
                        "RECOVERY_EVIDENCE_CHANGED",
                    )
                    if isolate:
                        enforce(
                            self.clock() < instant(receipt["lookback_expires_utc"]), "DELTA_GAP"
                        )
                    if indexed_delta is not None:
                        indexed_delta.commit(db, state)
                    state.update(values)
                    state["recovery"] = None
                    state["retained_delta_recovery"] = receipt
                    state["last_production_delta"] = {
                        "attempt": attempt,
                        "approval_sha256": approval,
                        "watermark": receipt["watermark"],
                        "mode": "RETAINED_RESPONSE_RECOVERY",
                    }
                    self.store.save(db, state)
            except (CandidateError, PublicationError, RefreshError) as error:
                result = error
        if result is not None:
            raise result
        return {**receipt, "status": "ACCEPTED_PRIVATE_NOT_PUBLISHED"}

    def _publication(self, freshness=None):
        with self.store.review_connect(snapshot=True) as db:
            state = self.store.load(db)
            try:
                return self._project_publication(state, freshness, db)
            except (CandidateError, PublicationError, RefreshError) as error:
                failure = error
        raise failure

    def _project_publication(self, state, freshness, db):
        candidate = accepted_candidate(state, db, view="publication")
        enforce(
            state["active"] is None and state["recovery"] is None,
            "RECOVERY_REQUIRED",
        )
        enforce(instant(retrieval_evidence(candidate)) <= self.clock(), "CLOCK_ROLLBACK")
        snapshot, manifest, body = self._project(candidate, freshness)
        binding = {
            "operation": "INITIAL_NMS_PAGES_PUBLICATION_V1",
            "store_account_sha256": self.scope,
            "watermark": candidate["watermark"],
            "previous": LEGACY,
            "destination": DESTINATION,
            "manifest": manifest,
        }
        return binding, snapshot, body

    def review_publication(self):
        binding, snapshot, body = self._publication()
        return {
            **binding,
            "approval_sha256": digest(binding),
            "airports": len(snapshot["airports"]),
            "notices": sum(len(entry["notices"]) for entry in snapshot["airports"].values()),
            "coverage": "UNKNOWN",
            "compressed_snapshot_bytes": len(zlib.compress(body)),
        }

    def _stage(self, body, manifest):
        verify(body, manifest)
        path = self.root / "candidate.json"
        self.store.storage.validate_location(path)
        if path.exists():
            self._private(path)
            with path.open("rb") as stream:
                old = stream.read(MAX_PUBLIC_BYTES + 1)
            if old == body:
                return path
            enforce(
                instant(json.loads(old)["retrieved_utc"]) < instant(manifest["retrieved_utc"]),
                "OLDER_OR_CONFLICTING_SNAPSHOT",
            )
        self._write(path, body)
        self._private(path)
        verify(path.read_bytes(), manifest)
        return path

    def stage_review(self, expected_sha):
        with self.lock():
            binding, _, body = self._publication()
            approved(expected_sha, binding["manifest"]["sha256"])
            path = self._stage(body, binding["manifest"])
            return {"status": "PRIVATE_REVIEW_COPY", "path": str(path), **binding["manifest"]}

    def serve_review(self, expected_sha):
        from nms_review_server import serve_review

        binding, _, body = self._publication()
        approved(expected_sha, binding["manifest"]["sha256"])
        serve_review(body)

    def _check_delivery_time(self, manifest, policy, *, recovery_deadline=None):
        retrieved = instant(manifest["retrieved_utc"])
        deadline = recovery_deadline or retrieved + timedelta(hours=policy["freshness_hours"])
        enforce(retrieved <= self.clock() < deadline, "PENDING_PUBLICATION_EXPIRED")

    def _deliver(self, ops, pending, body, manifest, *, staged=False, recovery_deadline=None):
        saved = pending.get("manifest")
        enforce(saved is None or saved == manifest, "PENDING_PUBLICATION_CHANGED")
        if not staged:
            pending["manifest"] = manifest
            # A recurring cycle is already pending before acquisition. Persist
            # its manifest only after the exact stage is durable. A restart
            # before that point can finish staging under manual approval.
            if pending["kind"] == "initial":
                self._save(ops)
            self._stage(body, manifest)
            if pending["kind"] == "recurring":
                self._save(ops)
        previous = ops["verified"] or LEGACY

        def before_push():
            enforce(self.state() == ops, "RECOVERY_PUBLICATION_MISMATCH")
            self._verify_stage(body)
            self._check_delivery_time(
                manifest, pending["policy"], recovery_deadline=recovery_deadline
            )

        recurring = pending["kind"] == "recurring"
        options = {"before_push": before_push} if recurring else {}
        try:
            commit = self.delivery.publish(
                body, manifest, previous, progress=self.progress, **options
            )
            if recurring:
                enforce(self.state() == ops, "RECOVERY_PUBLICATION_MISMATCH")
                self._verify_stage(body)
        except PublicationError as error:
            # A windowless launcher has no durable stderr. Preserve only fixed codes.
            if not recurring:
                raise
            code = str(error) if str(error) in DELIVERY_ERRORS else "DELIVERY_FAILED"
            if "first_delivery_failure" not in pending and self.state() == ops:
                pending["first_delivery_failure"] = {
                    "code": code,
                    "utc": stamp(self.clock()),
                }
                self._save(ops)
            raise PublicationError(code) from None
        verified = {**manifest, "git_commit": commit}
        if pending["kind"] == "recurring":
            verified["standing_anchor"] = pending["policy"]["initial_verified_sha256"]
        ops.update(verified=verified, pending=None)
        self._save(ops)
        return {"status": "PUBLIC_DIGEST_VERIFIED", **ops["verified"]}

    def publish_initial(self, approval):
        with self.lock():
            self._require_no_replacement()
            binding, _, body = self._publication()
            approved(approval, digest(binding))
            ops = self.state()
            if ops["verified"] is not None:
                enforce(
                    ops["pending"] is None
                    and ops["verified"]["sha256"] == binding["manifest"]["sha256"],
                    "INITIAL_PUBLICATION_ALREADY_COMPLETED",
                )
                self.delivery.check_current(ops["verified"])
                return {"status": "PUBLIC_DIGEST_VERIFIED", **ops["verified"]}
            pending = ops["pending"]
            if pending is None:
                state, rows = self._ledger()
                enforce(
                    state.get("last_production_delta", {}).get("watermark") == binding["watermark"],
                    "SUPERVISED_DELTA_REQUIRED",
                )
                health = self._health(state, rows, self.clock())
                for code in health["blockers"]:
                    if code != "BUDGET_WAIT":
                        raise RefreshError(code)
                pending = ops["pending"] = {"kind": "initial", "approval": approval}
            enforce(
                pending["kind"] == "initial" and pending["approval"] == approval,
                "PENDING_PUBLICATION_CHANGED",
            )
            return self._deliver(ops, pending, body, binding["manifest"])

    def standing(
        self,
        interval_hours,
        freshness_hours,
        release,
        anchor=None,
        *,
        preserve_non_c070_conflicts=False,
        isolate_revision_conflicts=False,
        resume_staged_publication=False,
    ):
        self._require_no_replacement()
        return self._standing(
            self.state(),
            interval_hours,
            freshness_hours,
            release,
            anchor,
            preserve_non_c070_conflicts=preserve_non_c070_conflicts,
            isolate_revision_conflicts=isolate_revision_conflicts,
            resume_staged_publication=resume_staged_publication,
        )

    def _standing(
        self,
        ops,
        interval_hours,
        freshness_hours,
        release,
        anchor=None,
        *,
        preserve_non_c070_conflicts=False,
        isolate_revision_conflicts=False,
        resume_staged_publication=False,
    ):
        enforce(
            1 <= interval_hours <= 12
            and interval_hours < freshness_hours <= 24
            and re.fullmatch("[0-9a-f]{40}", release)
            and not (preserve_non_c070_conflicts and isolate_revision_conflicts),
            "INVALID_STANDING_CONFIGURATION",
        )
        enforce(ops["verified"] is not None, "INITIAL_PUBLICATION_REQUIRED")
        policy = {
            "operation": "STANDING_NMS_DELTA_AND_PAGES_V1",
            "store_account_sha256": self.scope,
            "release_commit": release,
            "interval_hours": interval_hours,
            "publication_interval_hours": interval_hours,
            "scheduler_tick_minutes": 15,
            "freshness_hours": freshness_hours,
            "initial_verified_sha256": anchor
            or ops["verified"].get("standing_anchor", ops["verified"]["sha256"]),
            "destination": DESTINATION,
            "provider_retries": 0,
            "standalone_initial_load": False,
        }
        if preserve_non_c070_conflicts:
            policy["preserve_non_c070_conflicts"] = True
        if isolate_revision_conflicts:
            policy["isolate_revision_conflicts"] = True
        if resume_staged_publication:
            policy["resume_staged_publication"] = True
        return {**policy, "approval_sha256": digest(policy)}

    def _resume_staged(self, ops, policy):
        pending = ops["pending"]
        enforce(
            policy.get("resume_staged_publication") is True
            and pending.get("policy") == policy
            and "manifest" in pending,
            "RECOVERY_REQUIRED",
        )
        return self._resume_recurring(ops, policy["approval_sha256"])

    def recurring(self, policy, approval, *, attest, credentials, transport):
        approved(approval, policy["approval_sha256"])
        approved(approval, digest({k: v for k, v in policy.items() if k != "approval_sha256"}))
        enforce(attest, "EXTERNAL_ACCOUNT_ATTESTATION_REQUIRED")
        auth_request(credentials)
        with self.lock():
            ops = self.state()
            if ops["pending"] is not None:
                # An explicitly approved delivery-only tick never enters acquisition.
                return self._resume_staged(ops, policy)
            previous = ops["verified"]
            enforce(previous is not None, "INITIAL_PUBLICATION_REQUIRED")
            enforce(
                previous.get("standing_anchor", previous["sha256"])
                == policy["initial_verified_sha256"],
                "STANDING_APPROVAL_ANCHOR_CHANGED",
            )
            with self.store.review_connect(snapshot=True) as db:
                control = replacement_control(db)
                if control is None:
                    state = self.store.load(db)
                    now = self.clock()
                    health, ledger_sha = self._delta_health(state, self._attempt_rows(db), now, db)
            enforce(control is None, "BASELINE_REPLACEMENT_IN_PROGRESS")
            for blocker in health["blockers"]:
                if blocker != "BUDGET_WAIT":
                    raise RefreshError(blocker)
            enforce(
                instant(health["retrieved_utc"]) == instant(previous["retrieved_utc"]),
                "UNPUBLISHED_PRIVATE_STATE",
            )
            if now < instant(previous["retrieved_utc"]) + timedelta(hours=policy["interval_hours"]):
                return {"status": "CADENCE_WAIT"}
            binding = self._bind_delta(state, health, ledger_sha, state["watermark"])
            if not self._storage_capacity(state)["storage_ready"]:
                raise RefreshError("PRIVATE_STORAGE_CAPACITY_UNAVAILABLE")
            self.delivery.check_current(previous, check_write=True)
            ops["pending"] = {
                "kind": "recurring",
                "prior_watermark": state["watermark"],
                "approval": approval,
                "policy": policy,
            }
            self._save(ops)

            def guard(db, current, at):
                new = self._delta_binding(
                    current, self._attempt_rows(db), at, state["watermark"], db
                )
                approved(binding["approval_sha256"], new["approval_sha256"])
                return approval

            self._collect(
                credentials=credentials,
                transport=transport,
                guard=guard,
                freshness=policy["freshness_hours"],
                preserve_non_c070_conflicts=policy.get("preserve_non_c070_conflicts") is True,
                isolate_revision_conflicts=policy.get("isolate_revision_conflicts") is True,
            )
            return self._resume_recurring(ops, approval)

    def _resume_recurring(self, ops, approval, *, manual=False):
        pending = ops["pending"]
        enforce(
            pending is not None and pending["kind"] == "recurring",
            "NO_PENDING_RECURRING_PUBLICATION",
        )
        policy = pending["policy"]
        staged = "manifest" in pending
        recovery_deadline = None
        with self.store.review_connect(snapshot=True) as db:
            state = self.store.load(db)
            try:
                enforce(replacement_control(db) is None, "BASELINE_REPLACEMENT_IN_PROGRESS")
                enforce(state["active"] is None and state["recovery"] is None, "RECOVERY_REQUIRED")
                receipt = state.get("retained_delta_recovery")
                if receipt and receipt["watermark"] == state["watermark"]:
                    enforce(manual, "RECOVERY_PUBLICATION_MISMATCH")
                    body, manifest, recovery_deadline = self._retained_delivery(
                        db, state, ops, receipt, approval
                    )
                else:
                    approved(approval, pending["approval"])
                    enforce(
                        instant(state["watermark"]) > instant(pending["prior_watermark"]),
                        "DELTA_NOT_ACCEPTED",
                    )
                    body, manifest = self._accepted_delta(db, state, ops, staged=staged)
            except (CandidateError, PublicationError, RefreshError) as error:
                failure = error
            else:
                failure = None
        if failure is not None:
            raise failure
        # An unattended retry requires freshness even for verification. A
        # supervised restart may confirm bytes already delivered before a
        # crash. Every actual push checks the deadline in _deliver.
        if staged and not manual:
            self._check_delivery_time(manifest, policy)
        return self._deliver(
            ops, pending, body, manifest, staged=staged, recovery_deadline=recovery_deadline
        )

    def _retained_delivery(self, db, state, ops, receipt, approval):
        pending = ops["pending"]
        if receipt.get("isolate_revision_conflicts"):
            approved(approval, receipt["publication_approval_sha256"])
        else:
            approved(approval, pending["approval"])
        # Recheck the original accounted failure and response from this same
        # read transaction. The accepted receipt takes the read-only branch.
        self._retained_delta(
            db, state, receipt["attempt"], receipt["response_sha256"], pending["prior_watermark"]
        )
        binding, _, body = self._project_publication(
            state, pending["policy"]["freshness_hours"], db
        )
        enforce(
            instant(binding["watermark"]) > instant(pending["prior_watermark"]),
            "DELTA_NOT_ACCEPTED",
        )
        original_pending = {
            key: value
            for key, value in pending.items()
            if key not in ("manifest", "first_delivery_failure")
        }
        enforce(
            receipt.get("recurring_publication", {}).get("publication_state_sha256")
            == digest({**ops, "pending": original_pending})
            and receipt["manifest"] == binding["manifest"]
            and instant(receipt["lookback_expires_utc"])
            == instant(binding["watermark"]) + LOOKBACK,
            "RECOVERY_PUBLICATION_MISMATCH",
        )
        if "manifest" in pending:
            self._verify_stage(body)
        # A separately reviewed retained response uses its cursor deadline.
        # Its original retrieval time and public stale warning never change.
        return body, binding["manifest"], instant(receipt["lookback_expires_utc"])

    def recover_publication(self, approval):
        with self.lock():
            return self._resume_recurring(self.state(), approval, manual=True)

    def _reset_binding(self, state, rows, ops, db=None):
        pending, active = ops["pending"], state["active"]
        enforce(state["recovery"] is None, "LEDGER_RECOVERY_REQUIRES_REVIEW")
        enforce(
            active is None or state.get("production_active_attempt") == active,
            "UNKNOWN_RESERVATION",
        )
        enforce(
            (active is not None or pending is not None)
            and (
                pending is None
                or pending["kind"] == "recurring"
                and pending["prior_watermark"] == state["watermark"]
                and "manifest" not in pending
            ),
            "PENDING_PUBLICATION_MUST_BE_RECOVERED",
        )
        blockers = self._health(state, rows, self.clock(), db)["blockers"]
        enforce("CLOCK_ROLLBACK" not in blockers, "CLOCK_ROLLBACK")
        if active is not None:
            match = [row for row in rows if row[0] == active]
            enforce(
                len(match) == 1
                and match[0][1] == "delta"
                and match[0][4] in ("RESERVED", "IO_RESERVED"),
                "UNKNOWN_RESERVATION",
            )
        binding = {
            "operation": "ACCOUNT_INTERRUPTED_NMS_CYCLE_V1",
            "store_account_sha256": self.scope,
            "watermark": state["watermark"],
            "active_attempt": active,
            "attempts_sha256": digest(rows),
            "pending_sha256": digest(pending),
            "external_account_attestation_required": True,
        }
        return {**binding, "approval_sha256": digest(binding)}

    def review_reset(self):
        state, rows = self._ledger()
        return self._reset_binding(state, rows, self.state())

    def reset_interruption(self, approval, *, attest):
        enforce(attest, "EXTERNAL_ACCOUNT_ATTESTATION_REQUIRED")
        approved(approval, self.review_reset()["approval_sha256"])
        with self.lock():
            self._require_no_replacement()
            ops = self.state()
            with self.store.connect() as db, self.store.transaction(db):
                state = self.store.load(db)
                binding = self._reset_binding(state, self._attempts(db), ops, db)
                approved(approval, binding["approval_sha256"])
                active = state["active"]
                if active is not None:
                    db.execute(
                        "UPDATE attempts SET status=?,error=?,last_io=? WHERE id=?",
                        ("FAILED_ACCOUNTED", "INTERRUPTED_UNCERTAIN", stamp(self.clock()), active),
                    )
                    state["active"] = None
                    state.pop("production_active_attempt", None)
                    state.pop("production_active_approval", None)
                    self.store.save(db, state)
            if ops["pending"] is not None:
                ops["pending"] = None
                self._save(ops)
            return {"status": "INTERRUPTION_ACCOUNTED", "watermark": binding["watermark"]}

    def verify_publication(self):
        manifest = self.state()["verified"]
        enforce(manifest is not None, "NO_VERIFIED_PUBLICATION")
        verify(self.delivery.read_public(), manifest)
        return {"status": "PUBLIC_DIGEST_VERIFIED", **manifest}

    def recover_journal(self):
        with self.lock():
            journal = self.store.root / "account.sqlite3-journal"
            self._private(journal)
            with journal.open("rb") as source:
                hot = any(source.read(8))
                if hot:
                    source.seek(0)
                    archived_sha = hashlib.file_digest(source, "sha256").hexdigest()
                    archive = self.root / f"rollback-{archived_sha}.sqlite3-journal"
                    self.store.storage.validate_location(archive)
                    if not archive.exists():
                        enforce(
                            shutil.disk_usage(self.root).free > journal.stat().st_size,
                            "PRIVATE_STORAGE_CAPACITY_UNAVAILABLE",
                        )
                        temporary = self.root / f".rollback-{uuid4().hex}.next"
                        self.store.storage.private_write(temporary, b"")
                        source.seek(0)
                        with temporary.open("wb") as target:
                            shutil.copyfileobj(source, target, length=1024 * 1024)
                            target.flush()
                            os.fsync(target.fileno())
                        self.store.storage.replace(temporary, archive)
                    self._private(archive)
                    with archive.open("rb") as evidence:
                        enforce(
                            hashlib.file_digest(evidence, "sha256").hexdigest() == archived_sha,
                            "JOURNAL_EVIDENCE_MISMATCH",
                        )
                else:
                    archived_sha = None
            with self.store.connect(archived_hot_journal_sha256=archived_sha) as db:
                self.store.load(db)
            return self.status()


ROOT = Path(__file__).resolve().parents[2]


def verify_release(expected):
    try:
        commands = (
            ("rev-parse", "HEAD"),
            ("diff", "--quiet", "HEAD", "--"),
            ("ls-files", "--others", "--exclude-standard", "--", "scripts/notam"),
        )
        results = [
            subprocess.run(
                ["git", "-C", str(ROOT), *command],
                capture_output=True,
                check=True,
                timeout=20,
            ).stdout.strip()
            for command in commands
        ]
        enforce(results == [expected.encode("ascii"), b"", b""], "COLLECTOR_RELEASE_CHANGED")
    except (OSError, subprocess.SubprocessError):
        raise PublicationError("COLLECTOR_RELEASE_CHANGED") from None


def task_configuration(store, policy):
    conflict_args = (
        ["--preserve-non-c070-conflicts"] if policy.get("preserve_non_c070_conflicts") else []
    )
    if policy.get("isolate_revision_conflicts"):
        conflict_args.append("--isolate-revision-conflicts")
    if policy.get("resume_staged_publication"):
        conflict_args.append("--resume-staged-publication")
    return {
        "task_name": "Spatchin-NMS-Production",
        "working_directory": str(ROOT),
        "executable": sys.executable,
        "arguments": subprocess.list2cmdline(
            [
                "-E",
                "-s",
                "-B",
                str(Path(__file__).resolve()),
                "--store",
                str(store.root),
                "--account",
                store.account,
                "cycle",
                "--release-commit",
                policy["release_commit"],
                "--interval-hours",
                str(policy["interval_hours"]),
                "--freshness-hours",
                str(policy["freshness_hours"]),
                "--initial-sha256",
                policy["initial_verified_sha256"],
                "--approve",
                policy["approval_sha256"],
                "--external-history-attested",
                *conflict_args,
            ]
        ),
        "initial_state": "Disabled",
        "scheduler_tick_minutes": policy["scheduler_tick_minutes"],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--store", required=True)
    parser.add_argument("--account", required=True)
    commands = parser.add_subparsers(dest="command", required=True)
    sub = {
        name: commands.add_parser(name)
        for name in (
            "status",
            "review-delta",
            "catch-up",
            "review-retained-delta",
            "recover-retained-delta",
            "review-publication",
            "stage-review",
            "serve-review",
            "publish-initial",
            "verify-publication",
            "review-standing",
            "task-config",
            "cycle",
            "recover-publication",
            "review-interruption",
            "account-interruption",
            "recover-journal",
            "runtime-ready",
        )
    }
    for name in ("review-delta", "catch-up", "review-retained-delta", "recover-retained-delta"):
        sub[name].add_argument("--expect-watermark", required=True)
    for name in ("review-retained-delta", "recover-retained-delta"):
        sub[name].add_argument("--attempt", required=True)
        sub[name].add_argument("--response-sha256", required=True)
        conflict = sub[name].add_mutually_exclusive_group()
        conflict.add_argument("--preserve-unresolved-pair")
        conflict.add_argument("--isolate-revision-conflicts", action="store_true")
    for name in (
        "catch-up",
        "recover-retained-delta",
        "publish-initial",
        "cycle",
        "recover-publication",
        "account-interruption",
        "task-config",
    ):
        sub[name].add_argument("--approve", required=True)
    for name in ("catch-up", "cycle", "account-interruption"):
        sub[name].add_argument("--external-history-attested", action="store_true", required=True)
    sub["stage-review"].add_argument("--sha256", required=True)
    sub["serve-review"].add_argument("--sha256", required=True)
    for name in ("review-standing", "cycle", "task-config"):
        sub[name].add_argument("--resume-staged-publication", action="store_true")
        sub[name].add_argument("--interval-hours", type=int, default=6)
        sub[name].add_argument("--freshness-hours", type=int, default=12)
        sub[name].add_argument("--release-commit", required=True)
        conflict = sub[name].add_mutually_exclusive_group()
        conflict.add_argument("--preserve-non-c070-conflicts", action="store_true")
        conflict.add_argument("--isolate-revision-conflicts", action="store_true")
    sub["cycle"].add_argument("--initial-sha256", required=True)
    sub["recover-journal"].add_argument(
        "--confirm-sqlite-recovery", action="store_true", required=True
    )
    args = parser.parse_args()
    try:
        operations = Operations(
            Store(args.store, account=args.account),
            clock=lambda: datetime.now(timezone.utc),
            progress=lambda message: print(message, file=sys.stderr, flush=True),
        )
        command = args.command.replace("-", "_")
        if command in ("catch_up", "cycle"):
            if command == "catch_up":
                review = operations.review_delta(args.expect_watermark)
            else:
                verify_release(args.release_commit)
                review = operations._standing(
                    operations.state(),
                    args.interval_hours,
                    args.freshness_hours,
                    args.release_commit,
                    args.initial_sha256,
                    preserve_non_c070_conflicts=args.preserve_non_c070_conflicts,
                    isolate_revision_conflicts=args.isolate_revision_conflicts,
                    resume_staged_publication=args.resume_staged_publication,
                )
            approved(args.approve, review["approval_sha256"])
            connection = {
                "attest": args.external_history_attested,
                "credentials": {
                    "client_id": os.environ.get("FAA_NMS_CLIENT_ID"),
                    "client_secret": os.environ.get("FAA_NMS_CLIENT_SECRET"),
                },
                "transport": HTTPAdapter(timeout=TIMEOUT_SECONDS, max_bytes=MAX_RESPONSE_BYTES),
            }
            if command == "catch_up":
                result = operations.catch_up(args.expect_watermark, args.approve, **connection)
                result["live_network_authorized"] = True
            else:
                result = operations.recurring(review, args.approve, **connection)
        elif command in ("review_standing", "task_config"):
            verify_release(args.release_commit)
            result = operations.standing(
                args.interval_hours,
                args.freshness_hours,
                args.release_commit,
                preserve_non_c070_conflicts=args.preserve_non_c070_conflicts,
                isolate_revision_conflicts=args.isolate_revision_conflicts,
                resume_staged_publication=args.resume_staged_publication,
            )
            if command == "task_config":
                approved(args.approve, result["approval_sha256"])
                result = task_configuration(operations.store, result)
        elif command == "account_interruption":
            result = operations.reset_interruption(
                args.approve, attest=args.external_history_attested
            )
        elif command == "review_interruption":
            result = operations.review_reset()
        elif command == "runtime_ready":
            result = operations.status()
            auth_request(
                {
                    "client_id": os.environ.get("FAA_NMS_CLIENT_ID"),
                    "client_secret": os.environ.get("FAA_NMS_CLIENT_SECRET"),
                }
            )
            result["provider_environment_present"] = True
        elif command == "review_delta":
            result = operations.review_delta(args.expect_watermark)
        elif command in ("review_retained_delta", "recover_retained_delta"):
            evidence = (
                args.attempt,
                args.response_sha256,
                args.expect_watermark,
                args.preserve_unresolved_pair,
            )
            if command == "review_retained_delta":
                result = operations.review_retained_delta(
                    *evidence, isolate=args.isolate_revision_conflicts
                )
            else:
                result = operations.recover_retained_delta(
                    *evidence, args.approve, isolate=args.isolate_revision_conflicts
                )
        elif command == "stage_review":
            result = operations.stage_review(args.sha256)
        elif command == "serve_review":
            operations.serve_review(args.sha256)
            return
        elif command in ("publish_initial", "recover_publication"):
            result = getattr(operations, command)(args.approve)
        else:
            result = getattr(operations, command)()
        print(json.dumps(result, indent=2))
    except (RefreshError, PublicationError, CandidateError, StorageError) as error:
        parser.exit(1, f"{error}\n")
    except Exception as error:
        if resource_exhausted(error):
            code = "RESOURCE_EXHAUSTED"
        elif isinstance(error, (OSError, ValueError, TypeError, KeyError)):
            code = "OPERATIONS_STORAGE_OR_STATE_INVALID"
        else:
            code = "INTERNAL_ERROR"
        parser.exit(1, f"{code}\n")


if __name__ == "__main__":
    main()
