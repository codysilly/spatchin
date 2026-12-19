"""Native SQLite and local Git exercises for an interrupted indexed publication."""

from datetime import timedelta
import gzip
import json
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from tests.test_initial_load_airport_associations import airport, document, event, member
from tests.test_nms_baseline_candidate import envelope, feature
from tests.test_nms_baseline_replacement import SyntheticProvider
from tests.test_nms_indexed_candidate import indexed_store
from tests.test_nms_operations import RELEASE, SYNTHETIC_LEGACY, Scenario, notice
from tests.test_nms_refresh import CREDENTIALS
from nms_baseline_candidate import CandidateError
from nms_baseline_replacement import ARCHIVE_TABLE, Replacement, reviewed_quarantine
from nms_indexed_candidate import IndexedCandidate
from nms_operations import task_configuration
from nms_pages_delivery import PublicationError, sha256
from nms_refresh import encode, replacement_control
from nms_refresh_contract import RefreshError, instant, stamp


class ContinuityTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        s = self.s = Scenario(temp.name)
        with patch("nms_operations.LEGACY", SYNTHETIC_LEGACY):
            self.previous = s.first_publish()
        indexed_store(s.store)
        self.policy = s.operations.standing(
            1, 2, RELEASE, isolate_revision_conflicts=True, resume_staged_publication=True
        )
        s.now += timedelta(hours=1)
        self.transport = s.transport(
            notice("NEW", text="SYNTHETIC variant with archived catalog entry"),
            feature("NEW-INITIAL", "KORD", text="SYNTHETIC A"),
            feature("NEW-INITIAL", "KORD", text="SYNTHETIC B"),
            feature("OTHER", "KATL", text="SYNTHETIC unrelated"),
        )
        s.delivery.fail_push = True
        with self.assertRaisesRegex(PublicationError, "GIT_DELIVERY_FAILED"):
            s.cycle(self.policy, self.transport)
        s.delivery.fail_push = False
        s.reopen()
        self.pending = s.operations.state()
        self.stage = s.operations.root / "candidate.json"
        self.body = self.stage.read_bytes()
        self.assertEqual(sha256(self.body), self.pending["pending"]["manifest"]["sha256"])
        self.assertEqual(sha256(s.delivery.deployed()), self.previous["sha256"])
        self.provider = SyntheticProvider()
        self.replacement = Replacement(
            s.operations, "7" * 40, isolate_revision_conflicts=True, archive_expired_pending=True
        )

    def capture(self, phase):
        review = self.replacement.review_capture(phase)
        return self.replacement.capture(
            phase,
            review["approval_sha256"],
            attest=True,
            credentials=CREDENTIALS,
            transport=self.provider,
        )

    def test_retry_stops_at_freshness_boundary_or_changed_stage(self):
        s = self.s
        unused = s.transport()
        now = s.now
        commit = s.delivery._commit
        for change, code in (
            ("expiry", "PENDING_PUBLICATION_EXPIRED"),
            ("stage", "RECOVERY_PUBLICATION_MISMATCH"),
        ):
            with self.subTest(change=change):
                attempts = s.delivery.push_attempts
                s.delivery.race = 1
                builds = []

                def build(*args):
                    builds.append(commit(*args))
                    if len(builds) == 2:
                        if change == "expiry":
                            s.now = now + timedelta(hours=2)
                        else:
                            self.stage.write_bytes(self.body[:-1] + b"!")
                    return builds[-1]

                with patch.object(s.delivery, "_commit", side_effect=build):
                    with self.assertRaisesRegex(PublicationError, code):
                        s.cycle(self.policy, unused)
                self.assertEqual(len(builds), 2)
                self.assertEqual(s.delivery.push_attempts, attempts + 1)
                self.assertEqual(s.operations.state(), self.pending)
                self.assertEqual(sha256(s.delivery.deployed()), self.previous["sha256"])
                s.now = now
                self.stage.write_bytes(self.body)
                # Make the next synthetic writer's bytes distinct.
                (s.delivery.remote / "data/metars.json").write_bytes(b"weather reset")
                s.delivery.git("add", "data/metars.json")
                s.delivery.git("commit", "-m", "Synthetic weather tick")
        self.assertEqual(unused.requests, [])

    def test_changed_attempt_call_or_retained_body_blocks_resume_and_archival(self):
        s = self.s
        unused = s.transport()
        now = s.now
        receipt = s.operations.status()["last_production_delta"]
        attempt = receipt["attempt"]
        with s.store.review_connect() as db:
            body = db.execute("SELECT body FROM responses WHERE attempt=?", (attempt,)).fetchone()[
                0
            ]
        self.assertEqual(sha256(body), receipt["response_sha256"])
        for column, original, changed in (
            ("attempts SET status=? WHERE id=?", "ACCEPTED", "FAILED_ACCOUNTED"),
            (
                "calls SET at=? WHERE attempt=? AND stage='auth'",
                stamp(now),
                stamp(now + timedelta(seconds=1)),
            ),
            ("responses SET body=? WHERE attempt=?", body, body[:-1] + b"!"),
        ):
            with self.subTest(column=column):
                sql = "UPDATE " + column
                with s.store.connect() as db, s.store.transaction(db):
                    db.execute(sql, (changed, attempt))
                with self.assertRaisesRegex(PublicationError, "RECOVERY_PUBLICATION_MISMATCH"):
                    s.cycle(self.policy, unused)
                with self.assertRaisesRegex(PublicationError, "RECOVERY_PUBLICATION_MISMATCH"):
                    s.operations.recover_publication(self.policy["approval_sha256"])
                s.now += timedelta(hours=25)
                with self.assertRaisesRegex(RefreshError, "SUPERSEDED_PUBLICATION_INVALID"):
                    self.capture("initial")
                s.now = now
                with s.store.connect() as db, s.store.transaction(db):
                    db.execute(sql, (original, attempt))
        self.assertEqual(s.operations.state(), self.pending)
        self.assertEqual(unused.requests, [])
        self.assertEqual(self.provider.requests, [])
        self.assertEqual(s.delivery.pushes, 1)

    def test_manual_retry_checks_original_policy_and_never_replaces_an_altered_stage(self):
        s = self.s
        approval = self.policy["approval_sha256"]
        changed = {**self.policy, "interval_hours": 2, "freshness_hours": 3}
        s.operations._save(
            {**self.pending, "pending": {**self.pending["pending"], "policy": changed}}
        )
        with self.assertRaisesRegex(PublicationError, "RECOVERY_PUBLICATION_MISMATCH"):
            s.operations.recover_publication(approval)
        s.operations._save(self.pending)
        previous = s.delivery.deployed()
        self.stage.write_bytes(previous)
        with self.assertRaisesRegex(PublicationError, "RECOVERY_PUBLICATION_MISMATCH"):
            s.operations.recover_publication(approval)
        self.assertEqual(self.stage.read_bytes(), previous)
        self.assertEqual(s.operations.state(), self.pending)
        self.assertEqual(s.delivery.pushes, 1)

    def test_legacy_receipt_without_checksum_only_qualifies_for_supervised_archive(self):
        s = self.s
        policy = s.operations.standing(1, 2, RELEASE, isolate_revision_conflicts=True)
        approval = policy["approval_sha256"]
        pending = {**self.pending["pending"], "policy": policy, "approval": approval}
        s.operations._save({**self.pending, "pending": pending})
        with s.store.connect() as db, s.store.transaction(db):
            state = s.store.load(db)
            receipt = state["last_production_delta"]
            receipt.pop("response_sha256")
            receipt["approval_sha256"] = approval
            s.store.save(db, state)
        with self.assertRaisesRegex(PublicationError, "RECOVERY_PUBLICATION_MISMATCH"):
            s.operations.recover_publication(approval)
        s.now += timedelta(hours=25)
        review = self.replacement.review_capture("initial")
        self.assertEqual(review["archive_expired_pending"], pending["manifest"])
        self.assertEqual(self.provider.requests, [])
        self.assertEqual(s.delivery.pushes, 1)

    def test_manual_recovery_finishes_interrupted_staging_without_reacquisition(self):
        s = self.s
        approval = self.policy["approval_sha256"]
        s.operations.recover_publication(approval)
        s.now += timedelta(hours=1)
        tx = s.transport(notice("NEXT"))
        with (
            patch.object(s.operations, "_stage", side_effect=SystemExit),
            self.assertRaises(SystemExit),
        ):
            s.cycle(self.policy, tx)
        s.reopen()
        pending = s.operations.state()["pending"]
        self.assertNotIn("manifest", pending)
        self.assertEqual(self.stage.read_bytes(), self.body)
        with self.assertRaisesRegex(PublicationError, "RECOVERY_REQUIRED"):
            s.cycle(self.policy, tx)
        # Also cover a restart after writing candidate.json but before recording its manifest.
        with (
            patch.object(s.operations, "_save", side_effect=SystemExit),
            self.assertRaises(SystemExit),
        ):
            s.operations.recover_publication(approval)
        s.reopen()
        self.assertEqual(s.operations.state()["pending"], pending)
        self.assertNotEqual(self.stage.read_bytes(), self.body)
        self.assertEqual(
            s.operations.recover_publication(approval)["status"], "PUBLIC_DIGEST_VERIFIED"
        )
        self.assertEqual(self.stage.read_bytes(), s.delivery.deployed())
        self.assertEqual([request.stage for request in tx.requests], ["auth", "delta"])
        self.assertEqual(s.delivery.pushes, 3)

    def test_diagnostic_is_fixed_first_only_and_survives_restart(self):
        s = self.s
        pending = self.pending["pending"]
        self.assertEqual(
            pending.pop("first_delivery_failure"),
            {"code": "GIT_DELIVERY_FAILED", "utc": stamp(s.now)},
        )
        # Simulate an exit after staging and before recording the first failure.
        s.operations._save(self.pending)
        unused = s.transport()
        with patch.object(
            s.delivery, "publish", side_effect=PublicationError("synthetic untrusted text")
        ):
            with self.assertRaisesRegex(PublicationError, "^DELIVERY_FAILED$"):
                s.cycle(self.policy, unused)
        s.reopen()
        saved = s.operations.state()
        self.assertNotIn("untrusted", json.dumps(saved))
        self.assertEqual(
            saved["pending"]["first_delivery_failure"],
            {"code": "DELIVERY_FAILED", "utc": stamp(s.now)},
        )
        s.now += timedelta(minutes=15)
        s.delivery.fail_push = True
        with self.assertRaisesRegex(PublicationError, "GIT_DELIVERY_FAILED"):
            s.cycle(self.policy, unused)
        self.assertEqual(s.operations.state(), saved)
        self.assertEqual(unused.requests, [])

    def test_exit_after_push_before_receipt_rechecks_exact_bytes_without_another_push(self):
        s = self.s
        unused = s.transport()
        with (
            patch.object(s.operations, "_save", side_effect=SystemExit),
            self.assertRaises(SystemExit),
        ):
            s.cycle(self.policy, unused)
        self.assertEqual(s.delivery.deployed(), self.body)
        self.assertEqual(s.operations.state(), self.pending)
        s.reopen()
        result = s.cycle(self.policy, unused)
        self.assertEqual(result["status"], "PUBLIC_DIGEST_VERIFIED")
        self.assertEqual(s.delivery.pushes, 2)
        self.assertEqual(unused.requests, [])
        self.assertIsNone(s.operations.state()["pending"])

    def test_late_manual_verification_can_only_confirm_already_delivered_bytes(self):
        s = self.s
        unused = s.transport()
        with (
            patch.object(s.operations, "_save", side_effect=SystemExit),
            self.assertRaises(SystemExit),
        ):
            s.cycle(self.policy, unused)
        attempts = s.delivery.push_attempts
        s.reopen()
        s.now += timedelta(hours=2)
        with self.assertRaisesRegex(PublicationError, "PENDING_PUBLICATION_EXPIRED"):
            s.cycle(self.policy, unused)
        verified = s.operations.recover_publication(self.policy["approval_sha256"])
        self.assertEqual(verified["sha256"], sha256(self.body))
        self.assertEqual(s.delivery.push_attempts, attempts)
        self.assertEqual(unused.requests, [])

    def test_insufficient_space_blocks_before_git_or_pending_cycle(self):
        s = self.s
        unused = s.transport()
        s.cycle(self.policy, unused)
        s.now += timedelta(hours=1)
        before = s.operations.status()
        floor = before["capacity"]["storage_required_bytes"]
        with (
            patch("nms_operations.shutil.disk_usage", return_value=SimpleNamespace(free=floor - 1)),
            patch.object(s.delivery, "check_current") as checked,
        ):
            with self.assertRaisesRegex(RefreshError, "PRIVATE_STORAGE_CAPACITY_UNAVAILABLE"):
                s.cycle(self.policy, unused)
            checked.assert_not_called()
        self.assertEqual(s.operations.state(), before["publication"])
        self.assertEqual(s.operations.status()["accounted_attempts"], before["accounted_attempts"])
        self.assertEqual(unused.requests, [])

    def test_approved_delivery_only_tick_and_freshness_boundary(self):
        s = self.s
        policy = self.policy
        self.assertIn(
            "--resume-staged-publication", task_configuration(s.store, policy)["arguments"]
        )
        original = s.operations.standing(1, 2, RELEASE, isolate_revision_conflicts=True)
        self.assertNotEqual(original["approval_sha256"], policy["approval_sha256"])
        self.assertNotIn(
            "--resume-staged-publication", task_configuration(s.store, original)["arguments"]
        )
        before = s.operations.status()
        self.assertEqual(before["capacity"]["public_snapshot_bytes"], len(self.body))
        with patch("nms_operations.MAX_PUBLIC_BYTES", len(self.body) * 5 // 4):
            self.assertEqual(
                s.operations.status()["capacity"]["public_snapshot_warning"],
                "PUBLIC_SNAPSHOT_APPROACHING_LIMIT",
            )
        s.now += timedelta(minutes=15)
        unused = s.transport()
        with self.assertRaisesRegex(PublicationError, "RECOVERY_REQUIRED"):
            s.cycle(original, unused)
        self.stage.write_bytes(self.body[:-1] + b"!")
        with self.assertRaisesRegex(PublicationError, "RECOVERY_PUBLICATION_MISMATCH"):
            s.cycle(policy, unused)
        self.stage.write_bytes(self.body)
        self.assertEqual(s.operations.state(), self.pending)
        self.assertEqual(s.delivery.pushes, 1)
        result = s.cycle(policy, unused)
        self.assertEqual(result["status"], "PUBLIC_DIGEST_VERIFIED")
        self.assertEqual(s.delivery.deployed(), self.body)
        self.assertEqual(s.delivery.pushes, 2)
        self.assertIsNone(s.operations.state()["pending"])
        self.assertEqual(s.cycle(policy, unused)["status"], "CADENCE_WAIT")
        self.assertEqual(unused.requests, [])
        self.assertEqual([r.stage for r in self.transport.requests], ["auth", "delta"])
        after = s.operations.status()
        for key in ("watermark", "accounted_attempts", "accounted_calls", "retained_responses"):
            self.assertEqual(after[key], before[key])
        s.now += timedelta(minutes=45)
        s.cycle(policy, unused)
        self.assertEqual([r.stage for r in unused.requests], ["auth", "delta"])

    def test_stale_or_unbound_pending_cannot_be_released_or_silently_discarded(self):
        s = self.s
        unused = s.transport()
        s.now += timedelta(hours=2)
        with self.assertRaisesRegex(PublicationError, "PENDING_PUBLICATION_EXPIRED"):
            s.cycle(self.policy, unused)
        with self.assertRaisesRegex(PublicationError, "PENDING_PUBLICATION_EXPIRED"):
            s.operations.recover_publication(self.policy["approval_sha256"])
        with self.assertRaisesRegex(RefreshError, "REPLACEMENT_NOT_ELIGIBLE"):
            self.capture("initial")
        s.now += timedelta(hours=23)
        with self.assertRaisesRegex(RefreshError, "UNRESOLVED_REVISION_QUARANTINE"):
            Replacement(s.operations, RELEASE).review_capture("initial")
        with self.assertRaisesRegex(RefreshError, "SUPERSEDED_PUBLICATION_INVALID"):
            Replacement(s.operations, RELEASE, isolate_revision_conflicts=True).review_capture(
                "initial"
            )
        review = self.replacement.review_capture("initial")
        self.stage.write_bytes(self.body[:-1] + b"!")
        with self.assertRaisesRegex(RefreshError, "SUPERSEDED_PUBLICATION_INVALID"):
            self.capture("initial")
        self.stage.write_bytes(self.body)
        for key, replacement in (
            ("approval", "0" * 64),
            ("prior_watermark", "2025-01-01T00:00:00Z"),
        ):
            modified = {**self.pending, "pending": {**self.pending["pending"], key: replacement}}
            s.operations._save(modified)
            with self.assertRaisesRegex(RefreshError, "SUPERSEDED_PUBLICATION_INVALID"):
                self.capture("initial")
        s.operations._save(self.pending)
        with self.assertRaisesRegex(RefreshError, "APPROVAL_MISMATCH"):
            self.replacement.capture(
                "initial", "a" * 64, attest=True, credentials=CREDENTIALS, transport=self.provider
            )
        self.assertEqual(self.replacement.review_capture("initial"), review)
        self.assertEqual(self.provider.requests, [])
        self.assertEqual(unused.requests, [])
        self.assertEqual(s.delivery.pushes, 1)
        self.assertEqual(s.operations.state(), self.pending)

    def test_publication_rejects_relink_to_valid_older_revision_of_same_identity(self):
        s = self.s
        s.now += timedelta(hours=25)
        self.capture("initial")
        for phase, updated in (
            ("overlap", "2026-11-16T12:54:00Z"),
            ("catch-up", "2026-11-16T13:04:00Z"),
        ):
            s.now += timedelta(minutes=3)
            self.provider.delta = encode(
                envelope([feature("SAME-ID", "KORD", text=f"SYNTHETIC {phase}", updated=updated)])
            )
            self.capture(phase)
        review = self.replacement.review_acceptance()
        self.replacement.accept(review["reviewed_utc"], review["approval_sha256"], attest=True)
        self.replacement.review_publication(2)
        with s.store.connect() as db, s.store.transaction(db):
            index = IndexedCandidate(db, s.store.load(db))
            key = (index.generation, "SAME-ID")
            old = db.execute(
                "SELECT digest FROM nms_history WHERE generation=? AND identity=? AND kind='version'",
                key,
            ).fetchone()
            self.assertIsNotNone(old)
            db.execute(
                "UPDATE nms_catalog SET current=? WHERE generation=? AND identity=?", (*old, *key)
            )
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchall(), [("ok",)])
        with self.assertRaisesRegex(RefreshError, "LEDGER_CHANGED"):
            self.replacement.review_publication(2)
        self.assertEqual(s.operations.state(), self.pending)
        self.assertEqual(s.delivery.pushes, 1)

    def test_held_initial_keeps_both_literal_airports_and_requires_the_accepted_receipt(self):
        s = self.s
        s.now += timedelta(hours=25)
        self.provider.initial = gzip.compress(
            document(
                [member(event("A", "ATL") + airport("b", "KJFK", "A"), message_id="NEW-INITIAL")]
            ),
            mtime=0,
        )
        self.provider.continuation = True
        for phase in ("initial", "overlap", "catch-up"):
            self.capture(phase)
            s.now += timedelta(minutes=3)
        review = self.replacement.review_acceptance()
        self.assertEqual(review["incomplete_airports"], ["KATL", "KJFK", "KMEM", "KORD"])
        self.replacement.accept(review["reviewed_utc"], review["approval_sha256"], attest=True)
        with s.store.connect() as db, s.store.transaction(db):
            state = s.store.load(db)
            index = IndexedCandidate(db, state)
            entry = reviewed_quarantine(db, state, index.summary())["NEW-INITIAL"]
            record = entry["replacement_initials"][0]["record"]
            self.assertEqual(record["association_status"], "conflicting")
            self.assertEqual(record["airport_associations"], [])
            self.assertEqual(set(record["association_evidence"]), {"KATL", "KJFK"})
            public, _, _ = s.operations._project(index.projection(), 2)
            for code in review["incomplete_airports"]:
                self.assertEqual(public["airports"][code]["completeness"], "INCOMPLETE")
            self.assertFalse(
                any(
                    item["id"] == "NEW-INITIAL"
                    for airport_entry in public["airports"].values()
                    for item in airport_entry["notices"]
                )
            )
            key = (index.generation, "NEW-INITIAL")
            where = " WHERE generation=? AND identity=?"
            original = db.execute("SELECT details FROM nms_quarantine" + where, key).fetchone()[0]
            for field, altered in (
                ("response_sha256", "0" * 64),
                ("received_utc", stamp(s.now)),
                ("record.source_message_id", "OTHER"),
            ):
                with self.subTest(field=field):
                    db.execute(
                        "UPDATE nms_quarantine SET details=json_set(?,?,?)" + where,
                        (original, "$.replacement_initials[0]." + field, altered, *key),
                    )
                    with self.assertRaisesRegex(RefreshError, "QUARANTINE_EVIDENCE_INVALID"):
                        reviewed_quarantine(db, state, index.summary())
            changed = json.loads(original)
            changed["airport_associations"].remove("KJFK")
            db.execute("UPDATE nms_quarantine SET details=?" + where, (json.dumps(changed), *key))
            with self.assertRaisesRegex(CandidateError, "STORE_STATE_INVALID"):
                index.projection()
            with self.assertRaisesRegex(RefreshError, "QUARANTINE_EVIDENCE_INVALID"):
                reviewed_quarantine(db, state, index.summary())
            db.execute("UPDATE nms_quarantine SET details=?" + where, (original, *key))

    def test_replacement_archives_exact_pending_and_carries_quarantine_through_restart(self):
        s = self.s
        before = s.operations.status()
        with s.store.review_connect() as db:
            old_state = s.store.load(db)
            old = IndexedCandidate(db, old_state).reconstruct()
            original = db.execute("SELECT * FROM responses ORDER BY attempt,stage").fetchall()
        holds = old["revision_quarantine"]
        self.assertEqual(set(holds), {"NEW", "NEW-INITIAL"})
        self.assertIn("prior_catalog_entry", holds["NEW"])
        s.now += timedelta(hours=25)
        initial = self.capture("initial")
        s.now += timedelta(minutes=3)
        self.provider.delta = encode(
            envelope(
                [
                    feature("NEW-INITIAL", "KATL", text="SYNTHETIC still held"),
                    feature("DURING", "KORD", text="SYNTHETIC overlap"),
                ]
            )
        )
        overlap = self.capture("overlap")
        s.now += timedelta(minutes=3)
        self.provider.delta = encode(
            envelope(
                [
                    feature("DURING", "KORD", text="SYNTHETIC catchup"),
                    feature("UNHELD", "KATL", text="SYNTHETIC unaffected"),
                ]
            )
        )
        catchup = self.capture("catch-up")
        review = self.replacement.review_acceptance()
        self.assertEqual(review["prior_quarantine"]["identities"], 2)
        self.assertEqual(review["prior_quarantine"]["observations"], 4)
        self.assertEqual(review["quarantined_identities"], 3)
        self.assertEqual(review["incomplete_airports"], ["KATL", "KMEM", "KORD"])
        self.assertEqual(review["archive_expired_pending"], self.pending["pending"]["manifest"])
        self.assertEqual(s.operations.state(), self.pending)
        self.assertEqual(self.stage.read_bytes(), self.body)

        def accept():
            return self.replacement.accept(
                review["reviewed_utc"], review["approval_sha256"], attest=True
            )

        save = s.store.save

        def interrupt(db, state):
            save(db, state)
            raise SystemExit("synthetic interruption")

        with patch.object(s.store, "save", side_effect=interrupt), self.assertRaises(SystemExit):
            accept()
        now = s.now

        def expire(db, state):
            save(db, state)
            s.now = instant(review["expires_utc"])

        with (
            patch.object(s.store, "save", side_effect=expire),
            self.assertRaisesRegex(RefreshError, "STALE_APPROVAL"),
        ):
            accept()
        s.now = now

        def replace_stage(db, state):
            save(db, state)
            self.stage.write_bytes(self.body[:-1] + b"!")

        with (
            patch.object(s.store, "save", side_effect=replace_stage),
            self.assertRaisesRegex(RefreshError, "SUPERSEDED_PUBLICATION_INVALID"),
        ):
            accept()
        self.stage.write_bytes(self.body)
        with s.store.review_connect() as db:
            self.assertEqual(s.store.load(db)["watermark"], before["watermark"])
            self.assertEqual(db.execute("SELECT COUNT(*) FROM nms_generation").fetchone(), (1,))
            self.assertEqual(db.execute(f"SELECT COUNT(*) FROM {ARCHIVE_TABLE}").fetchone(), (0,))
        self.assertEqual(accept()["status"], "ACCEPTED_PRIVATE_NOT_PUBLISHED")
        self.assertEqual(accept()["status"], "ALREADY_ACCEPTED")
        s.reopen()
        self.assertEqual(s.operations.state(), self.pending)
        with s.store.review_connect() as db:
            archived = db.execute(
                f"SELECT prior_state,prior_operations,prior_stage FROM {ARCHIVE_TABLE}"
            ).fetchone()
            self.assertEqual(json.loads(archived[1]), self.pending)
            self.assertEqual(archived[2], self.body)
            self.assertEqual(IndexedCandidate(db, json.loads(archived[0])).reconstruct(), old)
            for row in original:
                self.assertEqual(
                    db.execute(
                        "SELECT * FROM responses WHERE attempt=? AND stage=?", row[:2]
                    ).fetchone(),
                    row,
                )
            current = IndexedCandidate(db, s.store.load(db)).reconstruct()
            self.assertTrue(replacement_control(db))
        held = current["revision_quarantine"]
        self.assertEqual(held["NEW"], holds["NEW"])
        self.assertEqual(
            held["NEW-INITIAL"]["observations"][:2], holds["NEW-INITIAL"]["observations"]
        )
        self.assertEqual(
            held["NEW-INITIAL"]["replacement_initials"][0]["response_sha256"], initial["sha256"]
        )
        self.assertEqual(
            [o["response_sha256"] for o in held["DURING"]["observations"]],
            [overlap["sha256"], catchup["sha256"]],
        )
        self.assertEqual(set(current["catalog"]), {"UNHELD"})
        with self.assertRaisesRegex(PublicationError, "BASELINE_REPLACEMENT_IN_PROGRESS"):
            s.cycle(self.policy, s.transport())
        publish = self.replacement.review_publication(2)
        approval = publish["approval_sha256"]
        s.delivery.fail_public = True
        with self.assertRaisesRegex(PublicationError, "PUBLIC_DEPLOYMENT_UNVERIFIED"):
            self.replacement.publish(2, approval)
        self.assertEqual(s.operations.state(), self.pending)
        s.delivery.fail_public = False
        result = self.replacement.publish(2, approval)
        self.assertEqual(self.replacement.publish(2, approval), result)
        self.assertEqual(s.delivery.pushes, 2)
        self.assertEqual(len(self.provider.requests), 6)
        after = s.operations.status()
        self.assertIsNone(after["publication"]["pending"])
        self.assertEqual(after["accounted_attempts"], before["accounted_attempts"] + 3)
        self.assertEqual(after["accounted_calls"], before["accounted_calls"] + 6)
        self.assertEqual(after["watermark"], review["proposed_watermark_utc"])
        snapshot = json.loads(s.delivery.deployed())
        self.assertEqual(len(snapshot["airports"]), 130)
        for code in review["incomplete_airports"]:
            self.assertEqual(snapshot["airports"][code]["completeness"], "INCOMPLETE")
        notices = [n["id"] for airport in snapshot["airports"].values() for n in airport["notices"]]
        self.assertEqual(notices, ["UNHELD"])
        self.assertNotIn(b"response_sha256", s.delivery.deployed())
        self.assertNotIn(b"SYNTHETIC still held", s.delivery.deployed())
        s.now += timedelta(hours=1)
        next_policy = s.operations.standing(1, 2, "7" * 40, isolate_revision_conflicts=True)
        s.cycle(next_policy, s.transport(notice("NEW-INITIAL", text="SYNTHETIC later")))
        self.assertNotIn(b"NEW-INITIAL", s.delivery.deployed())
        self.assertEqual(
            json.loads(s.delivery.deployed())["airports"]["KORD"]["completeness"], "INCOMPLETE"
        )
