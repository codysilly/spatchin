"""Run the supervised replacement with synthetic provider and isolated Pages bytes."""

from contextlib import contextmanager
from datetime import timedelta
import gzip
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zlib

from tests.test_initial_load_airport_associations import document, event, member
from tests.test_nms_baseline_candidate import envelope, feature
from tests.test_nms_operations import PUBLIC_BEFORE, RELEASE, LocalPages, initial
from tests.test_nms_refresh import CREDENTIALS, TOKEN, synthetic_store
from capture_initial_load import execute as standalone_initial
from nms_baseline_candidate import CandidateError, REQUIRED_ACTIVATION_GATES, _candidate_bytes
from nms_baseline_replacement import (
    ARCHIVE_TABLE,
    SPA_155_CAPTURE_RELEASE,
    SPA_155_DEADLINE,
    Replacement,
    ledger_digest,
    save_control,
)
from nms_engine import accepted_candidate, execute_offline_cycle
from nms_indexed_candidate import import_candidate
from nms_operations import Operations, digest
from nms_pages_delivery import PublicationError, verify
from nms_refresh import encode, replacement_control
from nms_refresh_contract import RefreshError, instant, stamp


class SimulatedPages:
    def __init__(self, predecessor=PUBLIC_BEFORE):
        self.public = self.source = predecessor
        self.pushes = 0
        self.fail_after_push = False
        self.fail_before_push = False

    def check_current(self, manifest):
        verify(self.source, manifest)
        verify(self.public, manifest)
        return "1" * 40

    def publish(self, body, manifest, previous, *, progress):
        verify(body, manifest)
        if self.fail_before_push:
            raise PublicationError("GIT_DELIVERY_FAILED")
        if self.source != body:
            self.check_current(previous)
            self.source = body
            self.pushes += 1
        if self.fail_after_push:
            raise PublicationError("PUBLIC_DEPLOYMENT_UNVERIFIED")
        self.public = self.source
        return "3" * 40


class SyntheticProvider:
    def __init__(self):
        self.requests = []
        self.initial = gzip.compress(
            document([member(event("MEM", "MEM"), message_id="NEW-INITIAL")]), mtime=0
        )
        self.delta = encode(envelope([feature("NEW-DELTA", "KORD")]))
        self.continuation = False
        self.interrupt = None
        self.fail = None

    def __call__(self, request, _limit):
        stage = request.stage
        self.requests.append((request.method, stage, request.url))
        if self.interrupt == stage:
            raise SystemExit("synthetic interruption")
        if self.fail == stage:
            raise OSError("synthetic transport failure")
        if stage == "auth":
            body = encode({"access_token": TOKEN})
        elif stage == "initial-aixm-soap":
            body = (
                b'{"status":"Success","data":{"url":"/v1/content/SYNTHETIC"}}'
                if self.continuation
                else self.initial
            )
        else:
            body = self.delta
        return 200, {}, body

    def stream(self, request, _limit, sink):
        self.requests.append((request.method, request.stage, request.url))
        sink(self.initial)
        if self.interrupt == "content":
            raise SystemExit("synthetic interruption")
        return 200, {"bytes": len(self.initial), "sha256": hashlib.sha256(self.initial).hexdigest()}


class Scenario:
    def __init__(self, directory, *, predecessor=PUBLIC_BEFORE, store=None):
        self.store = store if store is not None else synthetic_store(directory)
        self.delivery = SimulatedPages(predecessor)
        legacy = {
            "bytes": len(predecessor),
            "sha256": hashlib.sha256(predecessor).hexdigest(),
            "retrieved_utc": json.loads(predecessor)["retrieved_utc"],
        }
        self.now = instant(legacy["retrieved_utc"])
        self.ops = Operations(self.store, clock=lambda: self.now, delivery=self.delivery)
        self.replacement = Replacement(self.ops, RELEASE)
        execute_offline_cycle(
            self.store,
            mode="baseline",
            now=self.now,
            initial_records=[initial("OLD-BASELINE")],
            capture_started_utc=legacy["retrieved_utc"],
            activation_gates=dict.fromkeys(REQUIRED_ACTIVATION_GATES, True),
        )
        with self.ops.lock():
            verified = {**legacy, "git_commit": "1" * 40}
            self.ops._save({"schema": 1, "verified": verified, "pending": None})
            policy = self.ops.standing(1, 2, RELEASE)
            self.watermark = (self.store_state())["watermark"]
            self.ops._save(
                {
                    "schema": 1,
                    "verified": verified,
                    "pending": {
                        "kind": "recurring",
                        "prior_watermark": self.watermark,
                        "approval": policy["approval_sha256"],
                        "policy": policy,
                    },
                }
            )
            self.ops._stage(predecessor, legacy)
        self.failed_attempt = "f" * 32
        self.now += timedelta(hours=12)
        with self.store.connect() as db, self.store.transaction(db):
            state = self.store.load(db)
            at = stamp(self.now)
            db.execute(
                "INSERT INTO attempts VALUES (?,?,?,?,?,?)",
                (self.failed_attempt, "delta", at, at, "FAILED_ACCOUNTED", "CONFLICT"),
            )
            db.executemany(
                "INSERT INTO calls VALUES (?,?,?)",
                [(self.failed_attempt, phase, at) for phase in ("auth", "delta")],
            )
            db.execute(
                "INSERT INTO responses VALUES (?,?,?,?)",
                (self.failed_attempt, "delta", at, encode(envelope([feature("OLD-FAILED")]))),
            )
            state["recovery"] = "CONFLICT"
            state["attempt_count"] += 1
            state["call_count"] += 2
            state["response_count"] += 1
            self.store.save(db, state)
        self.now += timedelta(hours=25)
        self.provider = SyntheticProvider()

    def store_state(self):
        with self.store.review_connect() as db:
            return self.store.load(db)

    def capture(self, phase, approval=None, attest=True):
        if approval is None:
            approval = self.replacement.review_capture(phase)["approval_sha256"]
        return self.replacement.capture(
            phase, approval, attest=attest, credentials=CREDENTIALS, transport=self.provider
        )

    def capture_all(self):
        captured = []
        for phase in ("initial", "overlap", "catch-up"):
            captured.append(self.capture(phase))
            self.now += timedelta(minutes=3)
        return captured

    def accept(self, review=None):
        review = review or self.replacement.review_acceptance()
        return self.replacement.accept(
            review["reviewed_utc"], review["approval_sha256"], attest=True
        )

    def rows(self, attempt):
        with self.store.review_connect() as db:
            return [
                db.execute(f"SELECT * FROM {table} WHERE {key}=?", (attempt,)).fetchall()
                for table, key in (
                    ("attempts", "id"),
                    ("calls", "attempt"),
                    ("responses", "attempt"),
                )
            ]


class ReplacementTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.s = Scenario(self.temp.name)

    def capture_spa155_conflicts(
        self, airports=("ZZZZ", "ZZZZ", "ZZZZ"), *, extra=False, missing=False
    ):
        s = self.s
        s.now = instant(SPA_155_DEADLINE) - timedelta(hours=24) + timedelta(seconds=1)
        s.replacement = Replacement(s.ops, SPA_155_CAPTURE_RELEASE)
        first, second = [], []
        for index, airport in enumerate((*airports, "ZZZZ") if extra else airports):
            identity = f"SYNTHETIC-CONFLICT-{index}"
            first.append(feature(identity, airport))
            second.append(
                feature(identity, airport, text="CHANGED", updated="2026-11-16T12:54:00+00:00")
            )
        captures = [s.capture("initial")]
        for phase, features in (
            ("overlap", first),
            ("catch-up", second[:-1] if missing else second),
        ):
            s.now += timedelta(minutes=3)
            s.provider.delta = encode(envelope(features))
            captures.append(s.capture(phase))
        originals = {
            f"SYNTHETIC-CONFLICT-{index}": pair
            for index, pair in enumerate(zip(first[:3], second[:3]))
        }
        pairs = [hashlib.sha256(_candidate_bytes(pair)).hexdigest() for pair in originals.values()]
        return Replacement(s.ops, RELEASE), captures, originals, pairs

    def test_complete_replacement_with_git_and_postpush_recovery(self):
        s = self.s
        s.delivery = s.ops.delivery = LocalPages(Path(self.temp.name))
        s.provider.continuation = True
        old_attempt = s.rows(s.failed_attempt)
        old_snapshot = s.store.snapshot()
        old_ops = s.ops.state()
        captures = s.capture_all()
        self.assertEqual(
            [c[1] for c in s.provider.requests],
            ["auth", "initial-aixm-soap", "content", "auth", "delta", "auth", "delta"],
        )
        self.assertTrue(all(c[0] == "POST" for c in s.provider.requests if c[1] == "auth"))
        self.assertIn("allowRedirect=false", s.provider.requests[1][2])
        self.assertEqual(s.store.snapshot(), old_snapshot)
        self.assertEqual(s.store_state()["recovery"], "CONFLICT")
        self.assertEqual(s.ops.state(), old_ops)
        capture_rows = [s.rows(c["attempt"]) for c in captures]
        with s.store.review_connect() as db:
            prior_state = db.execute("SELECT document FROM state").fetchone()[0]
        review = s.replacement.review_acceptance()
        accepted = s.accept(review)
        self.assertEqual(s.accept(review)["status"], "ALREADY_ACCEPTED")
        self.assertEqual(s.rows(s.failed_attempt), old_attempt)
        self.assertEqual([s.rows(c["attempt"]) for c in captures], capture_rows)
        after = s.store_state()
        self.assertIsNone(after["recovery"])
        self.assertIn("NEW-INITIAL", accepted_candidate(after)["catalog"])
        self.assertEqual(after["watermark"], accepted["proposed_watermark_utc"])
        with s.store.review_connect() as db:
            archived = db.execute(
                f"SELECT prior_state,prior_operations,prior_stage FROM {ARCHIVE_TABLE}"
            ).fetchone()
        self.assertEqual(archived, (prior_state, encode(old_ops).decode(), PUBLIC_BEFORE))
        with self.assertRaisesRegex(PublicationError, "BASELINE_REPLACEMENT_IN_PROGRESS"):
            s.ops.recover_publication(old_ops["pending"]["approval"])
        with self.assertRaisesRegex(PublicationError, "BASELINE_REPLACEMENT_IN_PROGRESS"):
            s.ops.standing(1, 2, RELEASE)
        pub = s.replacement.review_publication(2)
        good = pub["approval_sha256"]
        staged = s.replacement.stage_publication(2, pub["manifest"]["sha256"])
        verify(Path(staged["path"]).read_bytes(), pub["manifest"])
        s.delivery.fail_push = True
        with self.assertRaisesRegex(PublicationError, "GIT_DELIVERY_FAILED"):
            s.replacement.publish(2, good)
        self.assertEqual(s.ops.state(), old_ops)
        self.assertEqual(s.delivery.deployed(), PUBLIC_BEFORE)
        s.delivery.fail_push = False
        s.delivery.fail_public = True
        with self.assertRaisesRegex(PublicationError, "PUBLIC_DEPLOYMENT_UNVERIFIED"):
            s.replacement.publish(2, good)
        self.assertEqual(s.ops.state(), old_ops)
        self.assertEqual(s.delivery.deployed(), PUBLIC_BEFORE)
        self.assertEqual(s.delivery.pushes, 1)
        with self.assertRaisesRegex(RefreshError, "APPROVAL_MISMATCH"):
            s.replacement.publish(3, good)
        s.delivery.fail_public = False
        result = s.replacement.publish(2, good)
        self.assertEqual(result, s.replacement.publish(2, good))
        self.assertEqual(s.delivery.pushes, 1)
        verify(s.delivery.deployed(), pub["manifest"])
        self.assertEqual(
            s.ops.standing(1, 2, RELEASE)["initial_verified_sha256"], pub["manifest"]["sha256"]
        )
        self.assertEqual(len(s.provider.requests), 7)

    def test_indexed_replacement_publication_binds_same_length_historical_records(self):
        s = self.s
        with s.store.connect() as db, s.store.transaction(db):
            state = s.store.load(db)
            marker = import_candidate(db, accepted_candidate(state), "synthetic predecessor")
            state.update(production_candidate_b64=marker, catalog={})
            s.store.save(db, state)
            old_record, original = db.execute("SELECT digest,body FROM nms_record").fetchone()
        s.capture_all()
        s.accept()
        reviewed = s.replacement.review_publication(2)

        # Change only the zlib compression-level header, preserving the original
        # DEFLATE bytes, size, and decoded record hash.
        changed = original[:1] + b"\x9c" + original[2:]
        self.assertNotEqual(original, changed)
        self.assertEqual(len(original), len(changed))
        self.assertEqual(zlib.decompress(original), zlib.decompress(changed))
        with s.store.connect() as db, s.store.transaction(db):
            db.execute("UPDATE nms_record SET body=? WHERE digest=?", (changed, old_record))
        current = s.replacement.review_publication(2)
        self.assertEqual(reviewed["manifest"], current["manifest"])
        self.assertNotEqual(reviewed["ledger_sha256"], current["ledger_sha256"])
        with self.assertRaisesRegex(RefreshError, "APPROVAL_MISMATCH"):
            s.replacement.publish(2, reviewed["approval_sha256"])
        self.assertEqual(s.delivery.pushes, 0)
        self.assertEqual(
            s.replacement.publish(2, current["approval_sha256"])["status"], "PUBLIC_DIGEST_VERIFIED"
        )

    def test_ledger_digest_rejects_same_length_invalid_indexed_record(self):
        s = self.s
        with s.store.connect() as db, s.store.transaction(db):
            import_candidate(db, accepted_candidate(s.store.load(db)), "synthetic digest")
            ledger_digest(db, s.store)
            (original,) = db.execute("SELECT body FROM nms_record").fetchone()
            corrupt = original[:-1] + bytes([original[-1] ^ 1])
            self.assertEqual(len(original), len(corrupt))
            db.execute("UPDATE nms_record SET body=?", (corrupt,))
            with self.assertRaisesRegex(RefreshError, "LEDGER_CHANGED"):
                ledger_digest(db, s.store)

    def test_stale_or_missing_approvals_and_account_limits(self):
        s = self.s
        approval = s.replacement.review_capture("initial")["approval_sha256"]
        with self.assertRaisesRegex(RefreshError, "APPROVAL_MISMATCH"):
            s.capture("initial", "")
        with self.assertRaisesRegex(RefreshError, "ATTESTATION"):
            s.capture("initial", approval, attest=False)
        with self.assertRaisesRegex(RefreshError, "APPROVAL_MISMATCH"):
            Replacement(s.ops, "4" * 40).capture(
                "initial", approval, attest=True, credentials=CREDENTIALS, transport=s.provider
            )
        s.now -= timedelta(hours=25)
        with self.assertRaisesRegex(RefreshError, "REPLACEMENT_NOT_ELIGIBLE"):
            s.capture("initial", approval)
        s.now += timedelta(hours=25)
        with s.store.connect() as db, s.store.transaction(db):
            state = s.store.load(db)
            at = stamp(s.now - timedelta(hours=23))
            db.execute(
                "INSERT INTO attempts VALUES (?,?,?,?,?,NULL)",
                ("e" * 32, "bulk", at, at, "IMPORTED"),
            )
            state["attempt_count"] += 1
            s.store.save(db, state)
        with self.assertRaisesRegex(RefreshError, "BUDGET_WAIT"):
            s.capture("initial", approval)
        s.now += timedelta(hours=2)
        with self.assertRaisesRegex(RefreshError, "APPROVAL_MISMATCH"):
            s.capture("initial", approval)
        s.capture("initial")
        with self.assertRaisesRegex(RefreshError, "BUDGET_WAIT"):
            s.capture("overlap")
        self.assertEqual(len(s.provider.requests), 2)

    def test_capture_interruptions_are_counted_and_block_concurrent_acquisition(self):
        s = self.s
        s.provider.continuation = True
        s.provider.interrupt = "content"
        approval = s.replacement.review_capture("initial")["approval_sha256"]
        with s.ops.lock(), self.assertRaisesRegex(PublicationError, "OPERATOR_BUSY"):
            s.capture("initial", approval)
        self.assertEqual(s.provider.requests, [])
        with self.assertRaises(SystemExit):
            s.capture("initial", approval)
        state = s.store_state()
        active = state["active"]
        self.assertEqual(state["recovery"], "CONFLICT")
        with self.assertRaisesRegex(RefreshError, "RECOVERY_REQUIRED"):
            s.capture("initial", approval)
        with self.assertRaisesRegex(RefreshError, "RECOVERY_REQUIRED"):
            standalone_initial(
                s.store, clock=lambda: s.now, transport=s.provider, credentials=CREDENTIALS
            )
        self.assertEqual(len(s.provider.requests), 3)
        review = s.replacement.review_interruption()
        self.assertIn("content.partial", review["artifacts"])
        with self.assertRaisesRegex(RefreshError, "APPROVAL_MISMATCH"):
            s.replacement.account_interruption(active, "0" * 64, attest=True)
        account = lambda: s.replacement.account_interruption(
            active, review["approval_sha256"], attest=True
        )
        self.assertEqual(account(), account())
        self.assertEqual(s.rows(active)[0][0][4:], ("FAILED_ACCOUNTED", "INTERRUPTED_UNCERTAIN"))
        self.assertEqual(len(s.rows(active)[1]), 3)
        self.assertEqual(len(s.rows(active)[2]), 1)
        self.assertTrue(
            (s.store.root / "initial-load-evidence" / active / "content.partial").exists()
        )
        with self.assertRaisesRegex(RefreshError, "BUDGET_WAIT"):
            s.capture("initial")
        self.assertEqual(s.store_state()["attempt_count"], 2)
        self.assertEqual(s.store_state()["call_count"], 5)

    def test_imported_uncertainty_and_unrelated_hold_are_out_of_scope(self):
        s = self.s
        with s.store.connect() as db, s.store.transaction(db):
            db.execute(
                "UPDATE attempts SET status='IMPORTED_UNCERTAIN' WHERE id=?", (s.failed_attempt,)
            )
        with self.assertRaisesRegex(RefreshError, "RECOVERY_REQUIRED"):
            s.capture("initial")
        with s.store.connect() as db, s.store.transaction(db):
            db.execute(
                "UPDATE attempts SET status='FAILED_ACCOUNTED' WHERE id=?", (s.failed_attempt,)
            )
            state = s.store.load(db)
            state["recovery"] = "CLOCK_ROLLBACK"
            s.store.save(db, state)
        with self.assertRaisesRegex(RefreshError, "RECOVERY_REQUIRED"):
            s.capture("initial")
        self.assertEqual(s.provider.requests, [])

    def test_interruption_after_durable_receipt_recovers_capture_without_requests(self):
        s = self.s
        save = s.store.save

        def stop_before_capture_status(db, state):
            if state["active"] is None:
                raise SystemExit("capture receipt committed before interruption")
            save(db, state)

        with (
            patch.object(s.store, "save", stop_before_capture_status),
            self.assertRaises(SystemExit),
        ):
            s.capture("initial")
        report = s.replacement.review_interruption()
        self.assertEqual(report["recovered_capture_status"], "CAPTURED_INITIAL_LOAD")
        result = s.replacement.account_interruption(
            report["attempt"], report["approval_sha256"], attest=True
        )
        self.assertEqual(result["status"], "CAPTURED_INITIAL_LOAD")
        self.assertEqual(len(s.provider.requests), 2)
        s.now += timedelta(minutes=3)
        s.capture("overlap")
        self.assertEqual(len(s.provider.requests), 4)

    def test_exact_predecessor_and_rollback_at_acceptance(self):
        s = self.s
        report = s.replacement.review_capture("initial")
        s.delivery.public = PUBLIC_BEFORE.replace(b"airports", b"airportz")
        with self.assertRaisesRegex(PublicationError, "PUBLIC_DIGEST_MISMATCH"):
            s.capture("initial", report["approval_sha256"])
        self.assertEqual(s.provider.requests, [])
        s.delivery.public = PUBLIC_BEFORE
        captures = s.capture_all()
        before = s.store.snapshot()
        review = s.replacement.review_acceptance()
        path = s.store.root / "delta-probe-evidence" / captures[-1]["attempt"] / "response.geojson"
        original = path.read_bytes()
        path.write_bytes(original + b" ")
        with self.assertRaisesRegex(RefreshError, "EVIDENCE_INVALID"):
            s.accept(review)
        path.write_bytes(original)
        with self.assertRaisesRegex(RefreshError, "APPROVAL_MISMATCH"):
            s.accept({**review, "approval_sha256": "0" * 64})
        with patch.object(
            s.store, "save", side_effect=SystemExit("synthetic transaction interruption")
        ):
            with self.assertRaises(SystemExit):
                s.accept(review)
        self.assertEqual(s.store.snapshot(), before)
        with s.store.review_connect() as db:
            self.assertNotIn("acceptance", replacement_control(db))
            self.assertEqual(db.execute(f"SELECT count(*) FROM {ARCHIVE_TABLE}").fetchone()[0], 0)
        s.accept(review)
        self.assertEqual(len(s.provider.requests), 6)

    def test_invalid_and_conflicting_candidate_preserves_evidence_and_baseline(self):
        s = self.s
        s.capture("initial")
        s.now += timedelta(minutes=3)
        s.provider.delta = b"not valid json"
        with self.assertRaisesRegex(RefreshError, "INVALID_RESPONSE"):
            s.capture("overlap")
        with self.assertRaisesRegex(RefreshError, "BUDGET_WAIT"):
            s.capture("overlap")
        s.now += timedelta(minutes=3)
        s.provider.delta = encode(
            envelope(
                [feature("CONFLICT", text="SYNTHETIC A"), feature("CONFLICT", text="SYNTHETIC B")]
            )
        )
        s.capture("overlap")
        s.now += timedelta(minutes=3)
        s.provider.delta = encode(envelope([]))
        before = s.store.snapshot()
        with self.assertRaisesRegex(CandidateError, "CONFLICTING_UPDATE"):
            s.capture("catch-up")
        self.assertEqual(s.store.snapshot(), before)
        self.assertEqual(s.store_state()["recovery"], "CONFLICT")
        with s.store.review_connect() as db:
            self.assertEqual(
                db.execute(
                    "SELECT count(*) FROM responses WHERE body=?", (b"not valid json",)
                ).fetchone()[0],
                1,
            )
        self.assertEqual(len(s.provider.requests), 6)

    def test_changed_accounting_and_publication_receipt_after_verified_write_fault(self):
        s = self.s
        s.capture_all()
        review = s.replacement.review_acceptance()
        with s.store.connect() as db, s.store.transaction(db):
            body = s.rows(s.failed_attempt)[2][0][3]
            db.execute(
                "UPDATE responses SET body=? WHERE attempt=? AND stage='delta'",
                (body.replace(b"OLD-FAILED", b"OLD-ALTERD"), s.failed_attempt),
            )
        with self.assertRaisesRegex(RefreshError, "APPROVAL_MISMATCH"):
            s.accept(review)
        s.accept()
        pub = s.replacement.review_publication(2)
        save = s.ops._save

        def after_save(ops):
            save(ops)
            raise SystemExit("simulated crash after public record")

        with patch.object(s.ops, "_save", after_save), self.assertRaises(SystemExit):
            s.replacement.publish(2, pub["approval_sha256"])
        with s.store.review_connect() as db:
            self.assertIn("publication", replacement_control(db))
        s.replacement.publish(2, pub["approval_sha256"])
        self.assertEqual(s.delivery.pushes, 1)
        self.assertIsNone(s.ops.state()["pending"])

    def test_conflicting_catch_up_refuses_acceptance(self):
        s = self.s
        s.capture("initial")
        s.now += timedelta(minutes=3)
        s.capture("overlap")
        s.now += timedelta(minutes=3)
        s.provider.delta = encode(envelope([feature("NEW-DELTA", "KORD", text="CONFLICT")]))
        catch_up = s.capture("catch-up")
        before = s.store.snapshot()
        with self.assertRaisesRegex(CandidateError, "CONFLICTING_UPDATE"):
            s.replacement.review_acceptance()
        self.assertEqual(s.store.snapshot(), before)
        self.assertEqual(len(s.rows(catch_up["attempt"])[2]), 2)

    def test_unheld_expired_baseline_still_fences_standalone_acquisition(self):
        s = self.s
        with s.store.connect() as db, s.store.transaction(db):
            state = s.store.load(db)
            state["recovery"] = None
            s.store.save(db, state)
        s.ops._save({**s.ops.state(), "pending": None})
        s.capture("initial")
        s.now += timedelta(hours=25)
        with self.assertRaisesRegex(RefreshError, "RECOVERY_REQUIRED"):
            s.store.budget_review(s.now)
        self.assertIn("RECOVERY_REQUIRED", s.store.delta_budget_review(s.now)["blockers"])
        with self.assertRaisesRegex(RefreshError, "RECOVERY_REQUIRED"):
            standalone_initial(
                s.store, clock=lambda: s.now, transport=s.provider, credentials=CREDENTIALS
            )
        self.assertEqual(len(s.provider.requests), 2)

    def test_window_expires_during_oauth_without_sending_data_get(self):
        s = self.s
        first = s.capture("initial")
        s.now = instant(first["capture_started_utc"]) + timedelta(hours=24, seconds=-3)
        approval = s.replacement.review_capture("overlap")["approval_sha256"]

        def slow_auth(request, limit):
            result = s.provider(request, limit)
            s.now += timedelta(seconds=4)
            return result

        with self.assertRaisesRegex(RefreshError, "DELTA_GAP"):
            s.replacement.capture(
                "overlap", approval, attest=True, credentials=CREDENTIALS, transport=slow_auth
            )
        self.assertEqual(
            [request[1] for request in s.provider.requests], ["auth", "initial-aixm-soap", "auth"]
        )
        self.assertEqual(s.store_state()["attempt_count"], 3)
        self.assertEqual(s.store_state()["call_count"], 5)
        self.assertEqual(s.store_state()["recovery"], "CONFLICT")

    def test_first_publication_requires_exact_predecessor_even_if_source_has_candidate(self):
        s = self.s
        s.capture_all()
        s.accept()
        review = s.replacement.review_publication(2)
        approved = review["approval_sha256"]
        stage = s.replacement.stage_publication(2, review["manifest"]["sha256"])
        s.delivery.source = s.delivery.public = Path(stage["path"]).read_bytes()
        with self.assertRaisesRegex(PublicationError, "PUBLIC_DIGEST_MISMATCH"):
            s.replacement.publish(2, approved)
        with s.store.review_connect() as db:
            self.assertNotIn("publication", replacement_control(db))
        self.assertEqual(s.delivery.pushes, 0)
        self.assertEqual(len(s.provider.requests), 6)

    def test_hard_exit_during_acceptance_preserves_hot_journal_and_recovers(self):
        s = self.s
        captures = s.capture_all()
        review = s.replacement.review_acceptance()
        self.assert_acceptance_recovers(s.replacement, captures, review)

    def test_spa155_compatibility_and_separate_acceptance_survive_hard_exit(self):
        s = self.s
        replacement, captures, originals, pairs = self.capture_spa155_conflicts()
        with self.assertRaisesRegex(CandidateError, "CONFLICTING_UPDATE"):
            s.replacement.review_acceptance()
        with self.assertRaisesRegex(RefreshError, "REPLACEMENT_RELEASE_CHANGED"):
            replacement.review_acceptance()
        with self.assertRaisesRegex(RefreshError, "REPLACEMENT_RELEASE_CHANGED"):
            s.replacement.review_compatibility(pairs)
        with self.assertRaisesRegex(RefreshError, "REPLACEMENT_RELEASE_CHANGED"):
            replacement.review_capture("catch-up")
        with self.assertRaisesRegex(RefreshError, "REPLACEMENT_COMPATIBILITY_APPROVAL_REQUIRED"):
            replacement.review_acceptance(reviewed_pairs=pairs)
        compatibility = replacement.review_compatibility(pairs)
        self.assertEqual(compatibility["capture_release"], SPA_155_CAPTURE_RELEASE)
        self.assertEqual(compatibility["release"], RELEASE)
        self.assertEqual(instant(compatibility["expires_utc"]), instant(SPA_155_DEADLINE))
        self.assertEqual(
            compatibility["accounting"],
            {
                "attempts": 4,
                "calls": 8,
                "responses": 7,
                "active_reservations": 0,
            },
        )
        for phase, capture in zip(("initial", "overlap", "catch-up"), captures):
            evidence = compatibility["evidence"][phase]
            self.assertEqual(evidence["sha256"], capture["sha256"])
            self.assertEqual(evidence["attempt"], capture["attempt"])
            self.assertEqual(len(evidence["receipt_sha256"]), 64)
        options = {
            "reviewed_pairs": pairs,
            "compatibility_approval": compatibility["approval_sha256"],
        }
        with self.assertRaisesRegex(RefreshError, "APPROVAL_MISMATCH"):
            Replacement(s.ops, "7" * 40).review_acceptance(**options)
        with self.assertRaisesRegex(RefreshError, "APPROVAL_MISMATCH"):
            replacement.review_acceptance(**{**options, "reviewed_pairs": [*pairs[:2], "e" * 64]})
        review = replacement.review_acceptance(**options)
        self.assertEqual(review["compatibility"], compatibility)
        self.assertEqual(
            review["approval_sha256"],
            digest({key: value for key, value in review.items() if key != "approval_sha256"}),
        )
        s.now += timedelta(seconds=1)
        self.assertNotEqual(
            replacement.review_acceptance(**options)["approval_sha256"], review["approval_sha256"]
        )
        with self.assertRaisesRegex(RefreshError, "APPROVAL_MISMATCH"):
            replacement.accept(
                review["reviewed_utc"], compatibility["approval_sha256"], attest=True, **options
            )
        self.assert_acceptance_recovers(replacement, captures, review, **options)
        candidate = accepted_candidate(s.store_state())
        conflicts = candidate["unresolved_revision_conflicts"]
        self.assertEqual(len(conflicts), 3)
        self.assertEqual({item["pair_sha256"] for item in conflicts}, set(pairs))
        for item in conflicts:
            identity = item["prior"]["source_identity"]
            self.assertEqual(
                tuple(item[key]["original_feature"] for key in ("prior", "incoming")),
                originals[identity],
            )
            self.assertNotIn(identity, candidate["catalog"])
        self.assertEqual(len(s.ops._project(candidate, None)[0]["airports"]), 130)
        with s.store.review_connect() as db:
            self.assertEqual(replacement_control(db)["release"], SPA_155_CAPTURE_RELEASE)
            saved = replacement._accepted_receipt(db, review["approval_sha256"])
        self.assertEqual(saved["compatibility"], compatibility)
        self.assertEqual(s.delivery.pushes, 0)

    def test_spa155_rejects_missing_changed_and_duplicate_pair_digests(self):
        replacement, _, _, pairs = self.capture_spa155_conflicts()
        for invalid in (pairs[:2], [pairs[0]] * 3):
            with self.assertRaisesRegex(RefreshError, "REPLACEMENT_COMPATIBILITY_INVALID"):
                replacement.review_compatibility(invalid)
        with self.assertRaisesRegex(CandidateError, "CONFLICTING_UPDATE"):
            replacement.review_compatibility([*pairs[:2], "e" * 64])

    def test_spa155_rejects_unexpected_conflict(self):
        replacement, _, _, pairs = self.capture_spa155_conflicts(extra=True)
        with self.assertRaisesRegex(CandidateError, "CONFLICTING_UPDATE"):
            replacement.review_compatibility(pairs)

    def test_spa155_requires_every_reviewed_conflict_to_be_present(self):
        replacement, _, _, pairs = self.capture_spa155_conflicts(missing=True)
        with self.assertRaisesRegex(CandidateError, "CONFLICTING_UPDATE"):
            replacement.review_compatibility(pairs)

    def test_spa155_rejects_even_reviewed_c070_pair(self):
        replacement, _, _, pairs = self.capture_spa155_conflicts(("ZZZZ", "ZZZZ", "KMEM"))
        with self.assertRaisesRegex(CandidateError, "CONFLICTING_UPDATE"):
            replacement.review_compatibility(pairs)

    def test_spa155_rejects_changed_receipt_and_ledger(self):
        s = self.s
        replacement, captures, _, pairs = self.capture_spa155_conflicts()
        compatibility = replacement.review_compatibility(pairs)
        options = {
            "reviewed_pairs": pairs,
            "compatibility_approval": compatibility["approval_sha256"],
        }
        review = replacement.review_acceptance(**options)
        attempt = captures[-1]["attempt"]
        path = s.store.root / "delta-probe-evidence" / attempt / "receipt.json"
        receipt = path.read_bytes()
        path.write_bytes(receipt + b" ")
        with self.assertRaisesRegex(RefreshError, "EVIDENCE_INVALID"):
            replacement.accept(
                review["reviewed_utc"], review["approval_sha256"], attest=True, **options
            )
        with s.store.connect() as db, s.store.transaction(db):
            db.execute(
                "UPDATE responses SET body=? WHERE attempt=? AND stage='delta-probe-receipt'",
                (receipt + b" ", attempt),
            )
        with self.assertRaisesRegex(RefreshError, "APPROVAL_MISMATCH"):
            replacement.review_acceptance(**options)
        path.write_bytes(receipt)
        with s.store.connect() as db, s.store.transaction(db):
            db.execute(
                "UPDATE responses SET body=? WHERE attempt=? AND stage='delta-probe-receipt'",
                (receipt, attempt),
            )
            old_body = s.rows(s.failed_attempt)[2][0][3]
            db.execute(
                "UPDATE responses SET body=? WHERE attempt=? AND stage='delta'",
                (old_body.replace(b"OLD-FAILED", b"OLD-ALTERD"), s.failed_attempt),
            )
        with self.assertRaisesRegex(RefreshError, "APPROVAL_MISMATCH"):
            replacement.review_acceptance(**options)
        self.assertEqual(s.store_state()["recovery"], "CONFLICT")
        self.assertEqual(len(s.provider.requests), 6)

    def test_spa155_deadline_during_transaction_rolls_back(self):
        s = self.s
        replacement, _, _, pairs = self.capture_spa155_conflicts()
        compatibility = replacement.review_compatibility(pairs)
        options = {
            "reviewed_pairs": pairs,
            "compatibility_approval": compatibility["approval_sha256"],
        }
        review = replacement.review_acceptance(**options)
        before = s.store.snapshot()

        def expire_after_writes(db, control):
            save_control(db, control)
            s.now = instant(SPA_155_DEADLINE)

        with patch("nms_baseline_replacement.save_control", expire_after_writes):
            with self.assertRaisesRegex(RefreshError, "STALE_APPROVAL"):
                replacement.accept(
                    review["reviewed_utc"], review["approval_sha256"], attest=True, **options
                )
        self.assertEqual(s.store.snapshot(), before)
        with s.store.review_connect() as db:
            self.assertNotIn("acceptance", replacement_control(db))
            self.assertEqual(db.execute(f"SELECT count(*) FROM {ARCHIVE_TABLE}").fetchone()[0], 0)
        with self.assertRaisesRegex(RefreshError, "STALE_APPROVAL"):
            replacement.review_compatibility(pairs)
        with self.assertRaisesRegex(RefreshError, "STALE_APPROVAL"):
            replacement.review_acceptance(**options)

    def assert_acceptance_recovers(self, replacement, captures, review, **options):
        s = self.s
        previous_snapshot = s.store.snapshot()
        previous_ops = s.ops.state()
        accounting = [s.rows(item["attempt"]) for item in captures] + [s.rows(s.failed_attempt)]
        child = """
import json, os, sys
from tests.test_nms_baseline_replacement import Operations, Replacement, SimulatedPages, instant
from nms_refresh import Store
root, account, release, at, reviewed, approval, options = sys.argv[1:]
store = Store(root, account=account)
ops = Operations(store, clock=lambda: instant(at), delivery=SimulatedPages())
save = store.save
def stop(db, state):
    db.execute('PRAGMA cache_size=5')
    db.execute('PRAGMA cache_spill=1')
    save(db, state)
    os._exit(81)
store.save = stop
Replacement(ops, release).accept(reviewed, approval, attest=True, **json.loads(options))
"""
        result = subprocess.run(
            [
                sys.executable,
                "-B",
                "-c",
                child,
                str(s.store.root),
                s.store.account,
                replacement.release,
                stamp(s.now),
                review["reviewed_utc"],
                review["approval_sha256"],
                json.dumps(options),
            ],
            check=False,
        )
        self.assertEqual(result.returncode, 81)
        journal = s.store.root / "account.sqlite3-journal"
        hot = journal.read_bytes()
        self.assertTrue(any(hot[:8]))
        with self.assertRaisesRegex(RefreshError, "RECOVERY_REQUIRED"):
            with s.store.connect():
                self.fail("ordinary connections must leave the hot journal untouched")
        self.assertEqual(journal.read_bytes(), hot)
        s.ops.recover_journal()
        s.ops.recover_journal()
        archive = s.ops.root / f"rollback-{hashlib.sha256(hot).hexdigest()}.sqlite3-journal"
        self.assertEqual(archive.read_bytes(), hot)
        s.store.storage.verify_private(journal)
        s.store.storage.verify_private(archive)
        self.assertFalse(any(journal.read_bytes()[:8]))
        self.assertEqual(s.store.snapshot(), previous_snapshot)
        self.assertEqual(s.ops.state(), previous_ops)
        self.assertEqual(s.store_state()["recovery"], "CONFLICT")
        with s.store.review_connect() as db:
            self.assertNotIn("acceptance", replacement_control(db))
            self.assertEqual(db.execute(f"SELECT count(*) FROM {ARCHIVE_TABLE}").fetchone()[0], 0)
        self.assertEqual(
            [s.rows(item["attempt"]) for item in captures] + [s.rows(s.failed_attempt)], accounting
        )
        for status in ("ACCEPTED_PRIVATE_NOT_PUBLISHED", "ALREADY_ACCEPTED"):
            self.assertEqual(
                replacement.accept(
                    review["reviewed_utc"], review["approval_sha256"], attest=True, **options
                )["status"],
                status,
            )
        self.assertEqual(
            [s.rows(item["attempt"]) for item in captures] + [s.rows(s.failed_attempt)], accounting
        )
        self.assertEqual(len(s.provider.requests), 6)
