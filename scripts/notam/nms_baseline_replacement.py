"""Supervised replacement of an expired accepted NMS baseline on its authoritative ledger."""

import argparse
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import shutil
import sys
import zlib

if __name__ == "__main__":
    sys.dont_write_bytecode = True

import capture_global_delta as delta_capture
import capture_initial_load as initial_capture
from capture_storage import StorageError
from import_nms_history import HistoryImportError, strict_json
from nms_baseline_candidate import (
    CandidateError,
    InitialCandidateSink,
    MAX_CANDIDATE_BYTES,
    REQUIRED_ACTIVATION_GATES,
    _feature_key,
    _registry_indexes,
    incomplete_airports,
    literal_airports,
    production_state_values,
    promote_baseline,
    reconcile_delta,
)
from nms_candidate_storage import MAX_DELTA_CANDIDATE_BYTES
from nms_engine import accepted_candidate, delta_provenance
from nms_indexed_candidate import TABLES as INDEXED_TABLES
from nms_indexed_candidate import IndexedCandidate, import_candidate, is_indexed
from nms_http import HTTPAdapter
from nms_operations import DESTINATION, LOOKBACK, MIN_INTERVAL, Operations, digest, verify_release
from nms_pages_delivery import MAX_PUBLIC_BYTES, verify
from nms_publication import PublicationError, retrieval_evidence
from nms_refresh import Store, encode, replacement_control, source_record
from nms_refresh_contract import (
    RefreshError,
    auth_request,
    delta_request,
    instant,
    resource_exhausted,
    stamp,
)
from promote_nms_baseline import (
    ACCOUNTED_STATUSES,
    PromotionError,
    _capture,
    _check_files,
    associate_evidence,
)


PHASES = ("initial", "overlap", "catch-up")
CAPTURE_TABLE = "baseline_replacement_captures"
ARCHIVE_TABLE = "baseline_replacement_archive"
SPA_155_CAPTURE_RELEASE = "d04c6b95ab72cd4bda39661567c06352ca09813b"
SPA_155_DEADLINE = "2026-12-06T16:57:56Z"


class ReplacementError(PromotionError):
    CODES = PromotionError.CODES | set(
        """
        REPLACEMENT_NOT_ELIGIBLE REPLACEMENT_PHASE_MISMATCH REPLACEMENT_RELEASE_CHANGED
        REPLACEMENT_PUBLICATION_CHANGED NO_REPLACEMENT_RESERVATION NO_ACCEPTED_REPLACEMENT
        EXTERNAL_ACCOUNT_ATTESTATION_REQUIRED PRIVATE_STORAGE_CAPACITY_UNAVAILABLE
        PUBLICATION_PREDECESSOR_REQUIRED SUPERSEDED_PUBLICATION_INVALID
        REPLACEMENT_COMPATIBILITY_INVALID REPLACEMENT_COMPATIBILITY_APPROVAL_REQUIRED
        UNRESOLVED_REVISION_QUARANTINE QUARANTINE_EVIDENCE_INVALID
    """.split()
    )


def require(condition, code):
    if not condition:
        raise ReplacementError(code)


def approval_matches(approval, expected):
    require(
        isinstance(approval, str)
        and re.fullmatch("[0-9a-f]{64}", approval)
        and hmac.compare_digest(approval, expected),
        "APPROVAL_MISMATCH",
    )


def reviewed_pair_digests(value):
    require(
        isinstance(value, (list, tuple))
        and len(value) == 3
        and all(isinstance(item, str) and re.fullmatch("[0-9a-f]{64}", item) for item in value)
        and len(set(value)) == 3,
        "REPLACEMENT_COMPATIBILITY_INVALID",
    )
    return sorted(value)


def read_reviewed_pairs(store, filename):
    path = Path(filename)
    require(
        path.is_absolute() and not any((parent / ".git").exists() for parent in path.parents),
        "REPLACEMENT_COMPATIBILITY_INVALID",
    )
    try:
        for location in (path.parent, path):
            store.storage.validate_location(location)
            store.storage.verify_private(location)
        with path.open("rb") as stream:
            raw = stream.read(1025)
        require(len(raw) <= 1024, "REPLACEMENT_COMPATIBILITY_INVALID")
        pairs = strict_json(raw)
    except (OSError, StorageError, HistoryImportError):
        raise ReplacementError("REPLACEMENT_COMPATIBILITY_INVALID") from None
    return reviewed_pair_digests(pairs)


def cursor(at):
    return instant(at).replace(microsecond=0) - timedelta(seconds=1)


def bind_blob(result, db, table, column, rowid, *, record_digest=None):
    chunk_size = 1024 * 1024
    if record_digest is not None:
        decoded = hashlib.sha256()
        inflater = zlib.decompressobj()
        size = 0
    with db.blobopen(table, column, rowid, readonly=True) as blob:
        result.update(encode(len(blob)))
        while chunk := blob.read(chunk_size):
            result.update(chunk)
            if record_digest is not None:
                try:
                    while chunk:
                        raw = inflater.decompress(chunk, chunk_size)
                        size += len(raw)
                        require(
                            size <= MAX_DELTA_CANDIDATE_BYTES and not inflater.unused_data,
                            "LEDGER_CHANGED",
                        )
                        decoded.update(raw)
                        chunk = inflater.unconsumed_tail
                except zlib.error:
                    raise ReplacementError("LEDGER_CHANGED") from None
    if record_digest is not None:
        require(inflater.eof and decoded.hexdigest() == record_digest, "LEDGER_CHANGED")


def ledger_digest(db, store, *, publishing=False):
    """Bind the ledger contents without copying entire SQLite values into Python."""
    result = hashlib.sha256()
    for table, columns, order, streamed in (
        ("state", "singleton", "singleton", ("document",)),
        ("attempts", "*", "id", ()),
        ("calls", "*", "attempt,stage", ()),
        ("responses", "attempt,stage,at", "attempt,stage", ("body",)),
        ("baseline_replacement_control", "*", "singleton", ()),
        (CAPTURE_TABLE, "*", "attempt", ()),
        (
            ARCHIVE_TABLE,
            "approval,prior_operations,accepted,publication",
            "approval",
            ("prior_state", "prior_stage"),
        ),
    ):
        if publishing and table in ("baseline_replacement_control", ARCHIVE_TABLE):
            continue
        result.update(encode(table))
        if not db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)
        ).fetchone():
            continue
        for row in db.execute(f"SELECT rowid,{columns} FROM {table} ORDER BY {order}"):
            result.update(encode(row[1:]))
            for column in streamed:
                bind_blob(result, db, table, column, row[0])
    for table in INDEXED_TABLES:
        if not db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)
        ).fetchone():
            continue
        result.update(encode(table))
        if table == "nms_record":
            for rowid, record_digest in db.execute(
                "SELECT rowid,digest FROM nms_record ORDER BY digest"
            ):
                result.update(encode(record_digest))
                bind_blob(result, db, table, "body", rowid, record_digest=record_digest)
        else:
            for row in db.execute(f"SELECT * FROM {table} ORDER BY rowid"):
                result.update(encode(row))
    result.update(encode(store.import_marker()))
    return result.hexdigest()


def create_tables(db):
    db.execute("""CREATE TABLE IF NOT EXISTS baseline_replacement_control
                  (singleton INTEGER PRIMARY KEY CHECK(singleton=1), document TEXT NOT NULL)""")
    db.execute(f"""CREATE TABLE IF NOT EXISTS {CAPTURE_TABLE}
                   (attempt TEXT PRIMARY KEY, binding TEXT NOT NULL, approval TEXT NOT NULL,
                    interruption TEXT)""")
    db.execute(f"""CREATE TABLE IF NOT EXISTS {ARCHIVE_TABLE}
                   (approval TEXT PRIMARY KEY, prior_state TEXT NOT NULL, prior_operations TEXT NOT NULL,
                    prior_stage BLOB NOT NULL, accepted TEXT NOT NULL, publication TEXT)""")


def save_control(db, control):
    db.execute(
        "INSERT OR REPLACE INTO baseline_replacement_control VALUES (1,?)",
        (encode(control).decode(),),
    )


def _check_held_initials(db, expected):
    """Bind prior held Initial Loads to both accepted evidence and their retained receipts."""
    if not expected:
        return
    invalid = "QUARANTINE_EVIDENCE_INVALID"
    for approval, accepted in db.execute(f"SELECT approval,accepted FROM {ARCHIVE_TABLE}"):
        review = json.loads(accepted)
        initial = review["evidence"]["initial"]
        key = (initial["completed_utc"], initial["sha256"])
        if key not in expected:
            continue
        saved_approval = review.pop("approval_sha256")
        require(saved_approval == approval == digest(review), invalid)
        receipt, info, _ = _capture(db, initial["attempt"], initial=True)
        require(
            info[1] == initial["receipt_sha256"]
            and (receipt["capture_completed_utc"], receipt["sha256"]) == key,
            invalid,
        )
        expected.remove(key)
    require(not expected, invalid)


def _initial_warning_airports(record):
    # A conflicting location and linked AirportHeliport have no accepted
    # association. Both literal C070 locations still need incomplete warnings.
    return set(record["airport_associations"]).union(record["association_evidence"])


def reviewed_quarantine(db, state, candidate):
    """Only rehydrate held identities. Check their original response and warning evidence."""
    entries = (
        IndexedCandidate(db, state).iter_quarantine()
        if is_indexed(state)
        else candidate.get("revision_quarantine", {}).items()
    )
    _, codes, _ = _registry_indexes(None)
    held, observations, initials = {}, [], set()
    total = 0
    invalid = "QUARANTINE_EVIDENCE_INVALID"
    for identity, entry in entries:
        total += len(encode(entry))
        require(total <= MAX_CANDIDATE_BYTES, "CANDIDATE_SIZE_LIMIT")
        airports = set()
        revisions = {}
        for item in entry["observations"]:
            record = item["record"]
            feature = record["original_feature"]
            source = source_record(feature)
            when = instant(record["received_utc"])
            require(
                identity == source["id"] == record["source_identity"]
                and item["literal_airports"] == literal_airports(record, codes),
                invalid,
            )
            airports.update(item["literal_airports"])
            revisions.setdefault(instant(source["lastUpdated"]), set()).add(_feature_key(feature))
            observations.append((when, item))
        for evidence in entry.get("replacement_initials", []):
            record = evidence["record"]
            require(
                record["format"] == "AIXM_5_1_INITIAL_LOAD"
                and record["source_identity"] == record["source_message_id"] == identity,
                invalid,
            )
            initials.add((evidence["received_utc"], evidence["response_sha256"]))
            airports.update(_initial_warning_airports(record))
        require(
            entry["conflicting_revisions_utc"]
            and all(
                len(revisions.get(instant(at), ())) >= 2
                for at in entry["conflicting_revisions_utc"]
            )
            and sorted(airports) == entry["airport_associations"],
            invalid,
        )
        held[identity] = entry
    require(len(held) == len(candidate.get("revision_quarantine", ())), invalid)
    _check_held_initials(db, initials)
    # The resolver caches one decoded response. Group checks by retrieval time.
    resolve = delta_provenance(db, b"", None)
    for _, item in sorted(observations, key=lambda pair: pair[0]):
        require(resolve(item["record"]) == item["response_sha256"], invalid)
    return held


def carry_quarantine(candidate, held, initial):
    """Do not treat absence, a new Initial Load, or an AIXM match as resolution."""
    if not held:
        return
    candidate["revision_quarantine"] = held
    unresolved = []
    for current in candidate["unresolved_records"]:
        identity = current["source_identity"]
        if identity not in held:
            unresolved.append(current)
        else:
            hold_initial(held[identity], current, initial)
    candidate["unresolved_records"] = unresolved
    for identity, entry in held.items():
        match = candidate["catalog"].pop(identity, None)
        if match is not None:
            hold_initial(entry, match["current"], initial)


def hold_initial(entry, current, initial):
    entry.setdefault("replacement_initials", []).append(
        {
            "record": current,
            "response_sha256": initial["sha256"],
            "received_utc": initial["capture_completed_utc"],
        }
    )
    entry["airport_associations"] = sorted(
        set(entry["airport_associations"]) | _initial_warning_airports(current)
    )


class Replacement:
    def __init__(
        self,
        operations,
        release,
        *,
        isolate_revision_conflicts=False,
        archive_expired_pending=False,
    ):
        require(
            isinstance(release, str) and re.fullmatch("[0-9a-f]{40}", release), "INVALID_REQUEST"
        )
        self.ops = operations
        self.store = operations.store
        self.clock = operations.clock
        self.release = release
        self.isolate = isolate_revision_conflicts
        self.archive_pending = archive_expired_pending

    def _stage_bytes(self):
        path = self.ops.root / "candidate.json"
        self.store.storage.validate_location(path)
        if not path.exists():
            return b""
        self.ops._private(path)
        with path.open("rb") as stream:
            body = stream.read(MAX_PUBLIC_BYTES + 1)
        require(0 < len(body) <= MAX_PUBLIC_BYTES, "SUPERSEDED_PUBLICATION_INVALID")
        return body

    def _verify_historical_release(self, db, state, row, now):
        # The importer records an approved release in both the protected READY marker
        # and SQLite. Replacement approvals already bind the marker, state and rows.
        marker = self.store.import_marker()
        history = state.get("historical_uncertainty")
        attempt, _, _, last_io, _, error = row
        require(
            marker is not None
            and marker["approval_digest"] == state.get("import_digest")
            and isinstance(history, dict)
            and state["history_verified"] is True
            and history.get("status") == "RELEASED_BOUNDED_TIMING_UNCERTAINTY"
            and history.get("attempt_id") == attempt
            and history.get("upper_bound_utc") == last_io
            and history.get("uncertainty_retained") is True
            and history.get("unknown_individual_timestamps") is True
            and error == "IMPORTED_UNCERTAINTY",
            "RECOVERY_REQUIRED",
        )
        approval = history.get("release_approval_digest")
        count = history.get("known_call_count")
        require(
            isinstance(approval, str)
            and re.fullmatch("[0-9a-f]{64}", approval)
            and approval == marker.get("historical_release_approval_digest")
            and type(count) is int
            and count > 0,
            "RECOVERY_REQUIRED",
        )
        try:
            released = instant(history.get("released_utc"))
            confirmed = instant(history.get("inventory_confirmed_through_utc"))
            not_before = instant(history.get("release_not_before_utc"))
        except RefreshError:
            raise ReplacementError("RECOVERY_REQUIRED") from None
        require(
            instant(last_io) + LOOKBACK <= not_before <= released <= now
            and released - timedelta(minutes=5) <= confirmed <= released
            and confirmed <= instant(state["history_complete_through"]),
            "RECOVERY_REQUIRED",
        )
        total_calls, untimed_calls = db.execute(
            "SELECT count(*), count(CASE WHEN at='UNVERIFIED_TIME' THEN 1 END) "
            "FROM calls WHERE attempt=?",
            (attempt,),
        ).fetchone()
        require(total_calls == untimed_calls == count, "RECOVERY_REQUIRED")

    def _predecessor(self, db, state, ops, now, *, active=None):
        require(
            state["baseline"] is True
            and state["watermark"] is not None
            and isinstance(state.get("production_candidate_b64"), str),
            "BASELINE_REQUIRED",
        )
        require(now > instant(state["watermark"]) + LOOKBACK, "REPLACEMENT_NOT_ELIGIBLE")
        candidate = accepted_candidate(state, db)
        require(
            self.isolate or not candidate.get("revision_quarantine"),
            "UNRESOLVED_REVISION_QUARANTINE",
        )
        require(
            state["active"] == active
            and state["recovery"] in (None, "CONFLICT")
            and state.get("production_active_attempt") is None
            and state.get("production_active_approval") is None,
            "RECOVERY_REQUIRED",
        )
        require(instant(state["history_complete_through"]) <= now, "CLOCK_ROLLBACK")
        rows = self.ops._attempts(db)
        uncertain = [row for row in rows if row[4] == "IMPORTED_UNCERTAIN"]
        require(len(uncertain) <= 1, "RECOVERY_REQUIRED")
        if uncertain:
            self._verify_historical_release(db, state, uncertain[0], now)
        for row in rows:
            attempt, kind, reserved, last_io, status, _ = row
            allowed = status in ACCOUNTED_STATUSES
            allowed |= (
                active is not None and attempt == active and status in ("RESERVED", "IO_RESERVED")
            )
            require(allowed and kind in ("bulk", "delta", "other-data"), "RECOVERY_REQUIRED")
            require(instant(reserved) <= instant(last_io) <= now, "CLOCK_ROLLBACK")
        previous = ops["verified"]
        require(
            isinstance(previous, dict)
            and type(previous.get("bytes")) is int
            and 0 < previous["bytes"] <= MAX_PUBLIC_BYTES
            and re.fullmatch("[0-9a-f]{64}", previous.get("sha256", ""))
            and re.fullmatch("[0-9a-f]{40}", previous.get("git_commit", "")),
            "PUBLICATION_PREDECESSOR_REQUIRED",
        )
        require(instant(previous["retrieved_utc"]) <= now, "CLOCK_ROLLBACK")
        pending = ops["pending"]
        extra = {}
        if self.archive_pending:
            require(
                isinstance(pending, dict) and state["recovery"] is None,
                "SUPERSEDED_PUBLICATION_INVALID",
            )
            try:
                _, manifest = self.ops.accepted_stage(db, state, ops)
            except (PublicationError, CandidateError, StorageError, OSError):
                raise ReplacementError("SUPERSEDED_PUBLICATION_INVALID") from None
            require(
                now
                >= instant(manifest["retrieved_utc"])
                + timedelta(hours=pending["policy"]["freshness_hours"]),
                "SUPERSEDED_PUBLICATION_INVALID",
            )
            extra["archive_expired_pending"] = manifest
        elif pending is not None:
            require(
                isinstance(pending, dict)
                and pending.keys() == {"kind", "prior_watermark", "policy", "approval"}
                and pending["kind"] == "recurring"
                and pending["prior_watermark"] == state["watermark"],
                "SUPERSEDED_PUBLICATION_INVALID",
            )
            try:
                self.ops._retained_publication(state, ops, db=db)
            except PublicationError:
                raise ReplacementError("SUPERSEDED_PUBLICATION_INVALID") from None
        else:
            require(
                instant(retrieval_evidence(candidate)) == instant(previous["retrieved_utc"]),
                "SUPERSEDED_PUBLICATION_INVALID",
            )
        conflict = None
        if state["recovery"] == "CONFLICT":
            held = [
                r
                for r in rows
                if (r[1], r[4], r[5]) == ("delta", "FAILED_ACCOUNTED", "CONFLICT")
                and instant(r[2]) > instant(state["watermark"])
            ]
            require(pending is not None and len(held) == 1, "REPLACEMENT_NOT_ELIGIBLE")
            attempt, _, reserved, last_io, _, _ = held[0]
            calls = db.execute(
                "SELECT stage,at FROM calls WHERE attempt=? ORDER BY stage", (attempt,)
            ).fetchall()
            responses = db.execute(
                "SELECT stage,at,length(body),typeof(body) FROM responses WHERE attempt=?",
                (attempt,),
            ).fetchall()
            require(
                [item[0] for item in calls] == ["auth", "delta"]
                and len(responses) == 1
                and responses[0][0] == "delta"
                and responses[0][3] == "blob"
                and 0 < responses[0][2] <= delta_capture.MAX_RESPONSE_BYTES,
                "REPLACEMENT_NOT_ELIGIBLE",
            )
            received = responses[0][1]
            require(
                instant(reserved)
                <= instant(calls[0][1])
                <= instant(calls[1][1])
                <= instant(received)
                <= instant(last_io)
                and instant(calls[1][1]) - instant(state["watermark"]) <= LOOKBACK,
                "REPLACEMENT_NOT_ELIGIBLE",
            )
            conflict = {"attempt": attempt, "received_utc": received, "bytes": responses[0][2]}
        quarantine = {}
        if self.isolate:
            quarantine = reviewed_quarantine(db, state, candidate)
            extra["isolate_revision_conflicts"] = True
            extra["prior_quarantine"] = {
                "sha256": digest(quarantine),
                "identities": len(quarantine),
                "observations": sum(len(item["observations"]) for item in quarantine.values()),
                "incomplete_airports": sorted(
                    incomplete_airports({"revision_quarantine": quarantine})
                ),
            }
        return (
            {
                "prior_watermark": state["watermark"],
                "prior_hold": state["recovery"],
                "legacy_conflict": conflict,
                "prior_operations_sha256": digest(ops),
                "previous": previous,
                "destination": DESTINATION,
                **extra,
            },
            rows,
            quarantine,
        )

    def _evidence(self, db, attempt, phase, *, interrupted=False):
        initial = phase == "initial"
        receipt, info, body = _capture(db, attempt, initial=initial, interrupted=interrupted)
        prefix, filename = (
            ("initial-load-evidence", "initial-load.bin")
            if initial
            else ("delta-probe-evidence", "response.geojson")
        )
        directory = self.store.root / prefix / attempt
        files = {
            directory / "receipt.json": info,
            directory / filename: (receipt["bytes"], receipt["sha256"]),
        }
        binding = {
            "attempt": attempt,
            "receipt_sha256": info[1],
            "sha256": receipt["sha256"],
            "bytes": receipt["bytes"],
            "started_utc": receipt["capture_started_utc"],
            "completed_utc": receipt["capture_completed_utc"],
        }
        return receipt, binding, files, body

    def _capture_review(self, db, state, now, phase, candidate_sha=None):
        require(phase in PHASES, "INVALID_REQUEST")
        predecessor, rows, quarantine = self._predecessor(db, state, self.ops.state(), now)
        control = replacement_control(db)
        captures = {} if control is None else control["captures"]
        require(control is None or "acceptance" not in control, "REPLACEMENT_PHASE_MISMATCH")
        evidence = None
        since = None
        deadline = None
        if phase == "initial":
            if "initial" in captures:
                old = captures["initial"]
                if self._status(db, old) != "FAILED_ACCOUNTED":
                    receipt, _, _, _ = self._evidence(db, old, "initial")
                    require(
                        now > cursor(receipt["capture_started_utc"]) + LOOKBACK,
                        "REPLACEMENT_PHASE_MISMATCH",
                    )
        else:
            require(
                control is not None and control["release"] == self.release,
                "REPLACEMENT_RELEASE_CHANGED",
            )
            require(control["predecessor"] == predecessor, "REPLACEMENT_PUBLICATION_CHANGED")
            previous_phase = PHASES[PHASES.index(phase) - 1]
            require(
                previous_phase in captures
                and (
                    phase not in captures or self._status(db, captures[phase]) == "FAILED_ACCOUNTED"
                ),
                "REPLACEMENT_PHASE_MISMATCH",
            )
            receipt, evidence, files, _ = self._evidence(
                db, captures[previous_phase], previous_phase
            )
            _check_files(self.store, files)
            since = stamp(cursor(receipt["capture_started_utc"]))
            delta_request(since, now)
            # Both replays, review and atomic acceptance must fit the Initial Load window.
            initial, _, initial_files, _ = self._evidence(db, captures["initial"], "initial")
            if previous_phase != "initial":
                _check_files(self.store, initial_files)
            deadline = cursor(initial["capture_started_utc"]) + LOOKBACK
            require(now < deadline, "DELTA_GAP")
        require(
            all(
                now - max(instant(r[2]), instant(r[3])) >= MIN_INTERVAL
                and (
                    phase != "initial"
                    or r[1] != "bulk"
                    or now - max(instant(r[2]), instant(r[3])) >= LOOKBACK
                )
                for r in rows
            ),
            "BUDGET_WAIT",
        )
        request = (
            initial_capture.operation_digest()
            if phase == "initial"
            else delta_capture.operation_digest(since)
        )
        binding = {
            "operation": "NMS_REPLACEMENT_CAPTURE_V1",
            "phase": phase,
            "release": self.release,
            "store_account_sha256": self.ops.scope,
            "ledger_sha256": ledger_digest(db, self.store),
            **predecessor,
            "previous_capture": evidence,
            "prior_candidate_sha256": candidate_sha,
            "requested_since_utc": since,
            "expires_utc": stamp(deadline) if deadline else None,
            "request_contract_sha256": request,
            "external_account_attestation_required": True,
        }
        return {**binding, "approval_sha256": digest(binding)}, predecessor, captures, quarantine

    @staticmethod
    def _status(db, attempt):
        return db.execute("SELECT status FROM attempts WHERE id=?", (attempt,)).fetchone()[0]

    def review_capture(self, phase):
        receipts, bodies = {}, {}
        with self.store.review_connect() as db:
            db.execute("BEGIN")
            review, _, captures, quarantine = self._capture_review(
                db, self.store.load(db), self.clock(), phase
            )
            for earlier in PHASES[: PHASES.index(phase)]:
                receipts[earlier], _, _, bodies[earlier] = self._evidence(
                    db, captures[earlier], earlier
                )
        if receipts:
            candidate, _ = self._decode_and_reconcile(receipts, bodies, quarantine)
            review.pop("approval_sha256")
            review["prior_candidate_sha256"] = digest(candidate)
            review["approval_sha256"] = digest(review)
            require(self.clock() < instant(review["expires_utc"]), "DELTA_GAP")
        return review

    def _capacity(self, io_floor):
        required = io_floor + 2 * (self.store.root / "account.sqlite3").stat().st_size
        require(
            shutil.disk_usage(self.store.root).free >= required,
            "PRIVATE_STORAGE_CAPACITY_UNAVAILABLE",
        )

    def capture(self, phase, approval, *, attest, credentials, transport):
        require(attest, "EXTERNAL_ACCOUNT_ATTESTATION_REQUIRED")
        review = self.review_capture(phase)
        approval_matches(approval, review["approval_sha256"])
        if callable(credentials):
            credentials = credentials()
        auth_request(credentials)
        with self.ops.lock():
            self._capacity(
                initial_capture.MAX_CONTENT_BYTES
                if phase == "initial"
                else delta_capture.STORAGE_REQUIRED_BYTES
            )
            self.ops.delivery.check_current(review["previous"])

            def reserve(db, state, now, attempt):
                binding, predecessor, captures, _ = self._capture_review(
                    db, state, now, phase, review["prior_candidate_sha256"]
                )
                approval_matches(approval, binding["approval_sha256"])
                create_tables(db)
                captures = {} if phase == "initial" else captures
                captures[phase] = attempt
                db.execute(
                    f"INSERT INTO {CAPTURE_TABLE} VALUES (?,?,?,NULL)",
                    (attempt, encode(binding).decode(), approval),
                )
                save_control(
                    db, {"captures": captures, "predecessor": predecessor, "release": self.release}
                )

            options = {
                "credentials": credentials,
                "transport": transport,
                "clock": self.clock,
                "replacement_guard": reserve,
            }
            if phase == "initial":
                return initial_capture.execute(self.store, **options)
            return delta_capture.execute(
                self.store,
                since=review["requested_since_utc"],
                replacement_deadline=instant(review["expires_utc"]),
                **options,
            )

    def _interruption(self, db, state):
        control = replacement_control(db)
        active = state["active"]
        require(
            control is not None
            and active is not None
            and active in control["captures"].values()
            and self._status(db, active) in ("RESERVED", "IO_RESERVED"),
            "NO_REPLACEMENT_RESERVATION",
        )
        require(control["release"] == self.release, "REPLACEMENT_RELEASE_CHANGED")
        predecessor, _, _ = self._predecessor(
            db, state, self.ops.state(), self.clock(), active=active
        )
        require(predecessor == control["predecessor"], "REPLACEMENT_PUBLICATION_CHANGED")
        phase = next(phase for phase, attempt in control["captures"].items() if attempt == active)
        receipt_stage = "initial-load-receipt" if phase == "initial" else "delta-probe-receipt"
        complete = db.execute(
            "SELECT 1 FROM responses WHERE attempt=? AND stage=?", (active, receipt_stage)
        ).fetchone()
        recovered_status = None
        if complete:
            _, _, files, _ = self._evidence(db, active, phase, interrupted=True)
            _check_files(self.store, files)
            recovered_status = (
                "CAPTURED_INITIAL_LOAD" if phase == "initial" else "CAPTURED_DELTA_PROBE"
            )
        # Partial streamed content is evidence even though it lacks a complete receipt.
        artifacts = {}
        for parent in ("initial-load-evidence", "delta-probe-evidence"):
            directory = self.store.root / parent / active
            if not directory.parent.exists():
                continue
            self.ops._private(directory.parent)
            self.store.storage.validate_location(directory)
            if directory.exists():
                self.ops._private(directory)
                for path in sorted(directory.iterdir()):
                    self.ops._private(path)
                    with path.open("rb") as stream:
                        artifacts[path.name] = {
                            "bytes": os.fstat(stream.fileno()).st_size,
                            "sha256": hashlib.file_digest(stream, "sha256").hexdigest(),
                        }
        binding = {
            "operation": "NMS_REPLACEMENT_ACCOUNT_INTERRUPTION_V1",
            "release": self.release,
            "store_account_sha256": self.ops.scope,
            "ledger_sha256": ledger_digest(db, self.store),
            **predecessor,
            "attempt": active,
            "artifacts": artifacts,
            "recovered_capture_status": recovered_status,
            "external_account_attestation_required": True,
        }
        return {**binding, "approval_sha256": digest(binding)}

    def review_interruption(self):
        with self.store.review_connect() as db:
            db.execute("BEGIN")
            return self._interruption(db, self.store.load(db))

    def account_interruption(self, attempt, approval, *, attest):
        require(attest, "EXTERNAL_ACCOUNT_ATTESTATION_REQUIRED")
        with self.ops.lock(), self.store.connect() as db, self.store.transaction(db):
            state = self.store.load(db)
            saved = (
                db.execute(
                    f"SELECT interruption FROM {CAPTURE_TABLE} WHERE attempt=?", (attempt,)
                ).fetchone()
                if replacement_control(db)
                else None
            )
            if saved and saved[0]:
                binding = json.loads(saved[0])
                require(
                    binding["release"] == self.release
                    and binding["store_account_sha256"] == self.ops.scope,
                    "REPLACEMENT_RELEASE_CHANGED",
                )
                approval_matches(approval, binding["approval_sha256"])
            else:
                binding = self._interruption(db, state)
                require(binding["attempt"] == attempt, "NO_REPLACEMENT_RESERVATION")
                approval_matches(approval, binding["approval_sha256"])
                at = stamp(self.clock())
                last_io = db.execute(
                    "SELECT last_io FROM attempts WHERE id=?", (attempt,)
                ).fetchone()[0]
                require(instant(at) >= instant(last_io), "CLOCK_ROLLBACK")
                if binding["recovered_capture_status"]:
                    db.execute(
                        "UPDATE attempts SET status=? WHERE id=?",
                        (binding["recovered_capture_status"], attempt),
                    )
                else:
                    db.execute(
                        "UPDATE attempts SET status='FAILED_ACCOUNTED',error='INTERRUPTED_UNCERTAIN',last_io=? WHERE id=?",
                        (at, attempt),
                    )
                db.execute(
                    f"UPDATE {CAPTURE_TABLE} SET interruption=? WHERE attempt=?",
                    (encode(binding).decode(), attempt),
                )
                state["active"] = None
                self.store.save(db, state)
            return {
                "status": binding["recovered_capture_status"] or "INTERRUPTION_ACCOUNTED",
                "attempt": attempt,
            }

    def _capture_provenance(self, db, phase, evidence, receipt, binding):
        row = db.execute(
            f"SELECT binding,approval FROM {CAPTURE_TABLE} WHERE attempt=?", (evidence["attempt"],)
        ).fetchone()
        require(row is not None, "EVIDENCE_INVALID")
        try:
            saved = strict_json(row[0].encode())
        except HistoryImportError:
            raise ReplacementError("EVIDENCE_INVALID") from None
        require(isinstance(saved, dict), "EVIDENCE_INVALID")
        approval = saved.pop("approval_sha256", None)
        initial = phase == "initial"
        require(
            approval == row[1] == digest(saved)
            and saved.get("operation") == "NMS_REPLACEMENT_CAPTURE_V1"
            and saved.get("phase") == phase
            and saved.get("release") == SPA_155_CAPTURE_RELEASE
            and saved.get("store_account_sha256") == self.ops.scope
            and saved.get("expires_utc") == (None if initial else binding["expires_utc"])
            and saved.get("requested_since_utc")
            == (None if initial else receipt["requested_since_utc"]),
            "EVIDENCE_INVALID",
        )
        return approval

    def _acceptance_inputs(self, db, state, reviewed, *, reviewed_pairs=None):
        ops = self.ops.state()
        predecessor, _, quarantine = self._predecessor(db, state, ops, self.clock())
        control = replacement_control(db)
        require(
            control is not None and set(control["captures"]) == set(PHASES),
            "REPLACEMENT_PHASE_MISMATCH",
        )
        if reviewed_pairs is None:
            require(control["release"] == self.release, "REPLACEMENT_RELEASE_CHANGED")
        else:
            reviewed_pairs = reviewed_pair_digests(reviewed_pairs)
            require(
                not self.isolate
                and not self.archive_pending
                and control["release"] == SPA_155_CAPTURE_RELEASE
                and control["release"] != self.release
                and "acceptance" not in control,
                "REPLACEMENT_RELEASE_CHANGED",
            )
        require(control["predecessor"] == predecessor, "REPLACEMENT_PUBLICATION_CHANGED")
        files, evidence, receipts, bodies = {}, {}, {}, {}
        for phase in PHASES:
            receipt, evidence[phase], paths, bodies[phase] = self._evidence(
                db, control["captures"][phase], phase
            )
            receipts[phase] = receipt
            files.update(paths)
        for earlier, later in zip(PHASES, PHASES[1:]):
            first, second = receipts[earlier], receipts[later]
            lower = cursor(first["capture_started_utc"])
            require(
                instant(second["requested_since_utc"]) == lower
                and instant(first["capture_completed_utc"])
                <= instant(second["capture_started_utc"])
                and lower < cursor(second["capture_started_utc"])
                and instant(second["capture_completed_utc"]) <= min(lower + LOOKBACK, reviewed),
                "DELTA_GAP",
            )
        deadline = cursor(receipts["initial"]["capture_started_utc"]) + LOOKBACK
        require(reviewed <= self.clock(), "CLOCK_ROLLBACK")
        require(self.clock() < deadline, "STALE_APPROVAL")
        _check_files(self.store, files)
        staged = self._stage_bytes()
        if self.archive_pending:
            require(
                hashlib.sha256(staged).hexdigest()
                == predecessor["archive_expired_pending"]["sha256"],
                "SUPERSEDED_PUBLICATION_INVALID",
            )
        binding = {
            "operation": "NMS_REPLACEMENT_ACCEPT_V1",
            "release": self.release,
            "store_account_sha256": self.ops.scope,
            "ledger_sha256": ledger_digest(db, self.store),
            **predecessor,
            "evidence": evidence,
            "prior_stage_sha256": hashlib.sha256(staged).hexdigest(),
            "reviewed_utc": stamp(reviewed),
            "expires_utc": stamp(deadline),
            "external_account_attestation_required": True,
        }
        if reviewed_pairs is not None:
            require(deadline == instant(SPA_155_DEADLINE), "REPLACEMENT_COMPATIBILITY_INVALID")
            compatibility = {
                **{key: value for key, value in binding.items() if key != "reviewed_utc"},
                "operation": "NMS_SPA_155_REPLACEMENT_COMPATIBILITY_V1",
                "capture_release": control["release"],
                "capture_approvals": {
                    phase: self._capture_provenance(
                        db, phase, evidence[phase], receipts[phase], binding
                    )
                    for phase in PHASES
                },
                "accounting": {
                    "attempts": state["attempt_count"],
                    "calls": state["call_count"],
                    "responses": state["response_count"],
                    "active_reservations": 0,
                },
                "catch_up_pair_sha256": reviewed_pairs,
            }
            binding["compatibility"] = {**compatibility, "approval_sha256": digest(compatibility)}
        return binding, receipts, bodies, ops, staged, quarantine

    def _decode_and_reconcile(self, receipts, bodies, quarantine, *, reviewed_pairs=None):
        initial = receipts["initial"]
        directory = self.store.root / "initial-load-evidence" / initial["attempt"]
        started = initial["capture_started_utc"]
        sink = InitialCandidateSink(capture_started_utc=started)
        report = associate_evidence(
            directory,
            initial["sha256"],
            expected_bytes=initial["bytes"],
            storage=self.store.storage,
            record_sink=sink,
        )
        candidate = sink.finish()
        del sink
        candidate.update(
            initial_load_validation=report, capture_completed_utc=initial["capture_completed_utc"]
        )
        carry_quarantine(candidate, quarantine, initial)
        audits = {}
        provenance = {}
        for phase in (item for item in PHASES[1:] if item in receipts):
            receipt = receipts[phase]
            received = stamp(instant(receipt["capture_completed_utc"]))
            require(received not in provenance, "EVIDENCE_INVALID")
            provenance[received] = receipt["sha256"]
            candidate = reconcile_delta(
                candidate,
                strict_json(bodies.pop(phase)),
                requested_since_utc=receipt["requested_since_utc"],
                request_started_utc=receipt["capture_started_utc"],
                received_utc=receipt["capture_completed_utc"],
                isolate_revision_conflicts=self.isolate,
                response_provenance=lambda record: provenance.get(record["received_utc"]),
                preserve_unresolved_pairs=reviewed_pairs if phase == "catch-up" else None,
            )
            audits[phase] = candidate["delta_candidate"]["audit"]
        return candidate, audits

    def _build_candidate(self, receipts, bodies, reviewed, quarantine, *, reviewed_pairs=None):
        candidate, audits = self._decode_and_reconcile(
            receipts, bodies, quarantine, reviewed_pairs=reviewed_pairs
        )
        accepted = promote_baseline(
            candidate,
            gates=dict.fromkeys(sorted(REQUIRED_ACTIVATION_GATES), True),
            accepted_utc=stamp(reviewed),
        )
        accepted["watermark"] = stamp(cursor(receipts["catch-up"]["capture_started_utc"]))
        return accepted, audits

    def _project_acceptance(self, binding, receipts, bodies, reviewed, quarantine):
        compatibility = binding.get("compatibility")
        candidate, audits = self._build_candidate(
            receipts,
            bodies,
            reviewed,
            quarantine,
            reviewed_pairs=compatibility["catch_up_pair_sha256"] if compatibility else None,
        )
        body = encode(candidate)
        candidate_bytes = len(body)
        require(candidate_bytes <= MAX_CANDIDATE_BYTES, "CANDIDATE_SIZE_LIMIT")
        candidate_sha = hashlib.sha256(body).hexdigest()
        del body
        snapshot, manifest, _ = self.ops._project(candidate, None)
        require(len(snapshot["airports"]) == 130, "INVALID_CANDIDATE")
        require(
            instant(manifest["retrieved_utc"]) > instant(binding["previous"]["retrieved_utc"]),
            "DELTA_GAP",
        )
        require(self.clock() < instant(binding["expires_utc"]), "STALE_APPROVAL")
        projection = dict(
            candidate_sha256=candidate_sha,
            candidate_bytes=candidate_bytes,
            proposed_watermark_utc=candidate["watermark"],
            manifest_without_freshness=manifest,
            audits=audits,
            catalog_records=len(candidate["catalog"]),
        )
        if self.isolate:
            projection["quarantined_identities"] = len(candidate.get("revision_quarantine", {}))
            projection["incomplete_airports"] = sorted(incomplete_airports(candidate))
        return projection, candidate

    def review_compatibility(self, reviewed_pairs):
        reviewed_pairs = reviewed_pair_digests(reviewed_pairs)
        reviewed = self.clock()
        with self.store.review_connect() as db:
            db.execute("BEGIN")
            binding, receipts, bodies, _, _, quarantine = self._acceptance_inputs(
                db, self.store.load(db), reviewed, reviewed_pairs=reviewed_pairs
            )
        self._project_acceptance(binding, receipts, bodies, reviewed, quarantine)
        return binding["compatibility"]

    def _review_acceptance(self, reviewed, *, reviewed_pairs=None, compatibility_approval=None):
        require(
            (reviewed_pairs is None) == (compatibility_approval is None),
            "REPLACEMENT_COMPATIBILITY_APPROVAL_REQUIRED",
        )
        with self.store.review_connect() as db:
            db.execute("BEGIN")
            binding, receipts, bodies, _, _, quarantine = self._acceptance_inputs(
                db, self.store.load(db), reviewed, reviewed_pairs=reviewed_pairs
            )
        if reviewed_pairs is not None:
            approval_matches(compatibility_approval, binding["compatibility"]["approval_sha256"])
        projection, candidate = self._project_acceptance(
            binding, receipts, bodies, reviewed, quarantine
        )
        binding.update(projection)
        return {**binding, "approval_sha256": digest(binding)}, candidate

    def review_acceptance(self, *, reviewed_pairs=None, compatibility_approval=None):
        return self._review_acceptance(
            self.clock(),
            reviewed_pairs=reviewed_pairs,
            compatibility_approval=compatibility_approval,
        )[0]

    def _accepted_receipt(self, db, approval):
        if not db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (ARCHIVE_TABLE,)
        ).fetchone():
            return None
        row = db.execute(
            f"SELECT accepted FROM {ARCHIVE_TABLE} WHERE approval=?", (approval,)
        ).fetchone()
        if row:
            receipt = json.loads(row[0])
            require(
                receipt["release"] == self.release
                and receipt["store_account_sha256"] == self.ops.scope,
                "REPLACEMENT_RELEASE_CHANGED",
            )
            return receipt
        return None

    def accept(
        self, reviewed_utc, approval, *, attest, reviewed_pairs=None, compatibility_approval=None
    ):
        require(attest, "EXTERNAL_ACCOUNT_ATTESTATION_REQUIRED")
        require(
            isinstance(approval, str) and re.fullmatch("[0-9a-f]{64}", approval),
            "APPROVAL_MISMATCH",
        )
        with self.ops.lock():
            with self.store.review_connect() as db:
                prior = self._accepted_receipt(db, approval)
                if prior:
                    require(prior["reviewed_utc"] == reviewed_utc, "APPROVAL_MISMATCH")
                    compatibility = prior.get("compatibility")
                    if compatibility is not None:
                        approval_matches(compatibility_approval, compatibility["approval_sha256"])
                        require(
                            reviewed_pair_digests(reviewed_pairs)
                            == compatibility["catch_up_pair_sha256"],
                            "APPROVAL_MISMATCH",
                        )
                    else:
                        require(
                            reviewed_pairs is None and compatibility_approval is None,
                            "APPROVAL_MISMATCH",
                        )
                    return {**prior, "status": "ALREADY_ACCEPTED"}
            self._capacity(0)
            review, candidate = self._review_acceptance(
                instant(reviewed_utc),
                reviewed_pairs=reviewed_pairs,
                compatibility_approval=compatibility_approval,
            )
            approval_matches(approval, review["approval_sha256"])
            self.ops.delivery.check_current(review["previous"])
            with self.store.connect() as db, self.store.transaction(db):
                state = self.store.load(db)
                control = replacement_control(db)
                require(
                    control is not None and "acceptance" not in control,
                    "REPLACEMENT_PHASE_MISMATCH",
                )
                binding, _, bodies, prior_ops, stage, _ = self._acceptance_inputs(
                    db,
                    state,
                    instant(reviewed_utc),
                    reviewed_pairs=reviewed_pairs,
                )
                del bodies
                require(
                    all(review[key] == value for key, value in binding.items()), "LEDGER_CHANGED"
                )
                db.execute(
                    f"""INSERT INTO {ARCHIVE_TABLE} (approval,prior_state,prior_operations,prior_stage,accepted)
                               SELECT ?,document,?,?,? FROM state WHERE singleton=1""",
                    (approval, encode(prior_ops).decode(), stage, encode(review).decode()),
                )
                indexed_storage = None
                if is_indexed(state):
                    marker = import_candidate(db, candidate, [approval, review["candidate_sha256"]])
                    indexed_storage = marker, None
                values, _, _ = production_state_values(
                    candidate,
                    generated_utc=review["manifest_without_freshness"]["retrieved_utc"],
                    indexed_storage=indexed_storage,
                )
                state.update(values, recovery=None)
                state.pop("last_production_delta", None)
                state.pop("retained_delta_recovery", None)
                self.store.save(db, state)
                control["acceptance"] = approval
                save_control(db, control)
                if self.archive_pending:
                    # Generation import may take minutes. The external outbox must
                    # still be exactly the evidence archived by this transaction.
                    require(
                        self.ops.state() == prior_ops and self._stage_bytes() == stage,
                        "SUPERSEDED_PUBLICATION_INVALID",
                    )
                require(self.clock() < instant(review["expires_utc"]), "STALE_APPROVAL")
            return {**review, "status": "ACCEPTED_PRIVATE_NOT_PUBLISHED"}

    def _publication(self, db, freshness_hours):
        require(type(freshness_hours) is int and 1 <= freshness_hours <= 24, "INVALID_REQUEST")
        control = replacement_control(db)
        require(control is not None and "acceptance" in control, "NO_ACCEPTED_REPLACEMENT")
        receipt = self._accepted_receipt(db, control["acceptance"])
        require(receipt is not None, "NO_ACCEPTED_REPLACEMENT")
        state = self.store.load(db)
        require(state["active"] is None and state["recovery"] is None, "RECOVERY_REQUIRED")
        candidate = accepted_candidate(state, db, view="publication")
        if is_indexed(state):
            generation = digest([control["acceptance"], receipt["candidate_sha256"]])
            # A valid older revision for the same identity still passes the
            # record checksum and generation checks. Bind the actual projection
            # to acceptance before applying the separately approved freshness.
            matching = (
                state["production_candidate_b64"].split(":")[1] == generation
                and self.ops._project(candidate, None)[1] == receipt["manifest_without_freshness"]
            )
        else:
            matching = digest(candidate) == receipt["candidate_sha256"]
        require(
            matching and state["watermark"] == receipt["proposed_watermark_utc"],
            "LEDGER_CHANGED",
        )
        del state
        snapshot, manifest, body = self.ops._project(candidate, freshness_hours)
        require(instant(manifest["retrieved_utc"]) <= self.clock(), "CLOCK_ROLLBACK")
        binding = {
            "operation": "NMS_REPLACEMENT_PUBLICATION_V1",
            "release": self.release,
            "store_account_sha256": self.ops.scope,
            "acceptance_sha256": control["acceptance"],
            "ledger_sha256": ledger_digest(db, self.store, publishing=True),
            "prior_operations_sha256": receipt["prior_operations_sha256"],
            "previous": receipt["previous"],
            "candidate_sha256": receipt["candidate_sha256"],
            "watermark": candidate["watermark"],
            "destination": DESTINATION,
            "freshness_hours": freshness_hours,
            "manifest": manifest,
        }
        review = {**binding, "approval_sha256": digest(binding)}
        require(control.get("publication", review) == review, "APPROVAL_MISMATCH")
        return review, body, len(snapshot["airports"])

    def _publication_predecessor(self, review):
        ops = self.ops.state()
        if digest(ops) == review["prior_operations_sha256"]:
            return None
        verified = ops["verified"]
        require(
            ops["pending"] is None
            and isinstance(verified, dict)
            and verified.get("replacement_publication_sha256") == review["approval_sha256"]
            and all(verified.get(k) == v for k, v in review["manifest"].items()),
            "REPLACEMENT_PUBLICATION_CHANGED",
        )
        return verified

    def review_publication(self, freshness_hours):
        with self.store.review_connect() as db:
            db.execute("BEGIN")
            review, _, airports = self._publication(db, freshness_hours)
        self._publication_predecessor(review)
        return {**review, "airports": airports}

    def _stage_publication(self, review, body):
        manifest = review["manifest"]
        verify(body, manifest)
        path = self.ops.root / f"replacement-{review['approval_sha256']}.json"
        self.store.storage.validate_location(path)
        if not path.exists():
            self.ops._write(path, body)
        self.ops._private(path)
        with path.open("rb") as stream:
            verify(stream.read(MAX_PUBLIC_BYTES + 1), manifest)
        return path

    def stage_publication(self, freshness_hours, sha, *, serve=False):
        with self.ops.lock(), self.store.review_connect() as db:
            db.execute("BEGIN")
            review, body, _ = self._publication(db, freshness_hours)
            self._publication_predecessor(review)
            approval_matches(sha, review["manifest"]["sha256"])
            if serve:
                from nms_review_server import serve_review

                serve_review(body)
                return None
            path = self._stage_publication(review, body)
        return {"status": "PRIVATE_REVIEW_COPY", "path": str(path), **review["manifest"]}

    def publish(self, freshness_hours, approval):
        with self.ops.lock():
            with self.store.review_connect() as db:
                db.execute("BEGIN")
                control = replacement_control(db)
                if control is None:
                    verified = self.ops.state()["verified"]
                    require(
                        verified and verified.get("replacement_acceptance_sha256"),
                        "NO_ACCEPTED_REPLACEMENT",
                    )
                    row = db.execute(
                        f"SELECT publication FROM {ARCHIVE_TABLE} WHERE approval=?",
                        (verified["replacement_acceptance_sha256"],),
                    ).fetchone()
                    require(row and row[0], "NO_ACCEPTED_REPLACEMENT")
                    saved = json.loads(row[0])
                    approval_matches(approval, saved["review"]["approval_sha256"])
                    require(
                        saved["verified"] == verified
                        and saved["review"]["freshness_hours"] == freshness_hours
                        and saved["review"]["release"] == self.release
                        and saved["review"]["store_account_sha256"] == self.ops.scope,
                        "APPROVAL_MISMATCH",
                    )
                    self.ops.delivery.check_current(verified)
                    return {"status": "PUBLIC_DIGEST_VERIFIED", **verified}
                review, body, _ = self._publication(db, freshness_hours)
            approval_matches(approval, review["approval_sha256"])
            verified = self._publication_predecessor(review)
            # The already-pushed path is only recovery of a durable publication
            # approval. The first delivery must observe the approved predecessor.
            if "publication" not in control:
                self.ops.delivery.check_current(review["previous"])
            with self.store.connect() as db, self.store.transaction(db):
                control = replacement_control(db)
                require(
                    control["acceptance"] == review["acceptance_sha256"]
                    and control.get("publication", review) == review
                    and ledger_digest(db, self.store, publishing=True) == review["ledger_sha256"],
                    "LEDGER_CHANGED",
                )
                control["publication"] = review
                save_control(db, control)
            self._stage_publication(review, body)
            if verified is None:
                commit = self.ops.delivery.publish(
                    body, review["manifest"], review["previous"], progress=self.ops.progress
                )
                require(
                    isinstance(commit, str) and re.fullmatch("[0-9a-f]{40}", commit),
                    "REPLACEMENT_PUBLICATION_CHANGED",
                )
                verified = {
                    **review["manifest"],
                    "git_commit": commit,
                    "replacement_acceptance_sha256": review["acceptance_sha256"],
                    "replacement_publication_sha256": approval,
                }
                self.ops.delivery.check_current(verified)
                self._publication_predecessor(review)
                self.ops._save({"schema": 1, "verified": verified, "pending": None})
            else:
                self.ops.delivery.check_current(verified)
            with self.store.connect() as db, self.store.transaction(db):
                control = replacement_control(db)
                require(
                    control["publication"] == review
                    and self.ops.state()["verified"] == verified
                    and ledger_digest(db, self.store, publishing=True) == review["ledger_sha256"],
                    "LEDGER_CHANGED",
                )
                db.execute(
                    f"UPDATE {ARCHIVE_TABLE} SET publication=? WHERE approval=?",
                    (
                        encode({"review": review, "verified": verified}).decode(),
                        review["acceptance_sha256"],
                    ),
                )
                db.execute("DELETE FROM baseline_replacement_control WHERE singleton=1")
            return {"status": "PUBLIC_DIGEST_VERIFIED", **verified}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--store", required=True)
    parser.add_argument("--account", required=True)
    parser.add_argument("--release-commit", required=True)
    parser.add_argument("--isolate-revision-conflicts", action="store_true")
    parser.add_argument("--archive-expired-pending", action="store_true")
    commands = parser.add_subparsers(dest="command", required=True)
    for name in (
        "review-capture",
        "capture",
        "review-interruption",
        "account-interruption",
        "review-compatibility",
        "review-acceptance",
        "accept",
        "review-publication",
        "stage-publication",
        "serve-publication",
        "publish",
    ):
        sub = commands.add_parser(name)
        if name in ("review-capture", "capture"):
            sub.add_argument("phase", choices=PHASES)
        if name in ("capture", "account-interruption", "accept", "publish"):
            sub.add_argument("--approve", required=True)
        if name in ("capture", "account-interruption", "accept"):
            sub.add_argument("--external-history-attested", action="store_true", required=True)
        if name == "account-interruption":
            sub.add_argument("--attempt", required=True)
        if name == "accept":
            sub.add_argument("--reviewed-utc", required=True)
        if name in ("review-compatibility", "review-acceptance", "accept"):
            sub.add_argument("--reviewed-pairs-file", required=name == "review-compatibility")
        if name in ("review-acceptance", "accept"):
            sub.add_argument("--approve-compatibility")
        if name in ("review-publication", "stage-publication", "serve-publication", "publish"):
            sub.add_argument("--freshness-hours", type=int, required=True)
        if name in ("stage-publication", "serve-publication"):
            sub.add_argument("--sha256", required=True)
    args = parser.parse_args()
    try:
        verify_release(args.release_commit)
        replacement = Replacement(
            Operations(
                Store(args.store, account=args.account),
                clock=lambda: datetime.now(timezone.utc),
                progress=lambda message: print(message, file=sys.stderr, flush=True),
            ),
            args.release_commit,
            isolate_revision_conflicts=args.isolate_revision_conflicts,
            archive_expired_pending=args.archive_expired_pending,
        )
        if args.command == "capture":
            settings = initial_capture if args.phase == "initial" else delta_capture
            result = replacement.capture(
                args.phase,
                args.approve,
                attest=args.external_history_attested,
                credentials=lambda: {
                    "client_id": os.environ.get("FAA_NMS_CLIENT_ID"),
                    "client_secret": os.environ.get("FAA_NMS_CLIENT_SECRET"),
                },
                transport=HTTPAdapter(
                    timeout=settings.TIMEOUT_SECONDS,
                    max_bytes=initial_capture.MAX_CONTENT_BYTES
                    if args.phase == "initial"
                    else delta_capture.MAX_RESPONSE_BYTES,
                ),
            )
        elif args.command == "review-capture":
            result = replacement.review_capture(args.phase)
        elif args.command == "account-interruption":
            result = replacement.account_interruption(
                args.attempt, args.approve, attest=args.external_history_attested
            )
        elif args.command in ("review-compatibility", "review-acceptance", "accept"):
            pairs = (
                read_reviewed_pairs(replacement.store, args.reviewed_pairs_file)
                if args.reviewed_pairs_file is not None
                else None
            )
            if args.command == "review-compatibility":
                result = replacement.review_compatibility(pairs)
            else:
                options = {
                    "reviewed_pairs": pairs,
                    "compatibility_approval": args.approve_compatibility,
                }
                result = (
                    replacement.review_acceptance(**options)
                    if args.command == "review-acceptance"
                    else replacement.accept(
                        args.reviewed_utc,
                        args.approve,
                        attest=args.external_history_attested,
                        **options,
                    )
                )
        elif args.command == "publish":
            result = replacement.publish(args.freshness_hours, args.approve)
        elif args.command == "review-publication":
            result = replacement.review_publication(args.freshness_hours)
        elif args.command in ("stage-publication", "serve-publication"):
            result = replacement.stage_publication(
                args.freshness_hours, args.sha256, serve=args.command == "serve-publication"
            )
        else:
            result = getattr(replacement, args.command.replace("-", "_"))()
        if result is not None:
            print(json.dumps(result, indent=2))
    except (RefreshError, PublicationError, CandidateError, StorageError) as error:
        parser.exit(1, f"{error}\n")
    except Exception as error:
        parser.exit(
            1,
            "RESOURCE_EXHAUSTED\n"
            if resource_exhausted(error)
            else "REPLACEMENT_STORAGE_OR_EVIDENCE_INVALID\n",
        )


if __name__ == "__main__":
    main()
