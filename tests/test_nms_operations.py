"""Production entry points with an injected provider and a local Git/Pages simulation."""

from contextlib import redirect_stderr
from datetime import timedelta
import errno
from functools import partial
from io import StringIO
import json
import os
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from tests.test_nms_refresh import (
    CREDENTIALS,
    NOW,
    Transport,
    encode,
    envelope,
    feature,
    synthetic_store,
)
from tests.test_nms_baseline_candidate import initial
from nms_baseline_candidate import CandidateError, REQUIRED_ACTIVATION_GATES, reconcile_delta
from nms_candidate_storage import COMPACT_PREFIX
from nms_engine import accepted_candidate, execute_offline_cycle
from nms_operations import EMPTY, Operations, main
from nms_pages_delivery import PagesDelivery, PublicationError, sha256
from nms_refresh_contract import RefreshError, instant


PUBLIC_BEFORE = b'{"retrieved_utc":"2025-12-31T12:00:00Z","airports":{}}\n'
SYNTHETIC_LEGACY = {
    "bytes": len(PUBLIC_BEFORE),
    "sha256": sha256(PUBLIC_BEFORE),
    "retrieved_utc": "2025-12-31T12:00:00Z",
}
RELEASE = "2" * 40
LOCAL_TEXT = "SYNTHETIC RWY 18L lighting report\r\nSECOND ORIGINAL LINE\rTHIRD"


def notice(*args, local=True, **kwargs):
    record = feature(*args, **kwargs)
    record["properties"]["coreNOTAMData"]["notamTranslation"] = (
        [{"type": "LOCAL_FORMAT", "simpleText": LOCAL_TEXT}] if local else []
    )
    return record


class LocalPages(PagesDelivery):
    def __init__(self, parent, *, predecessor=PUBLIC_BEFORE):
        self.fail_public = False
        self.fail_push = False
        self.race = 0
        self.lose_ack = False
        self.push_attempts = 0
        self.wait_checks = 1
        self.last_good = predecessor
        self.pushes = 0
        remote = parent / "remote"
        remote.mkdir()
        super().__init__(parent, remote=remote, read_public=self.deployed, wait=lambda _: None)
        self.git("init", "-b", "main")
        (remote / "data").mkdir()
        (remote / "data/notams.json").write_bytes(predecessor)
        (remote / "data/metars.json").write_bytes(b"weather before")
        self.git("add", "data")
        self.git("commit", "-m", "Synthetic baseline")
        self.git("config", "receive.denyCurrentBranch", "updateInstead")

    def git(self, *args):
        return super()._git(self.remote, *args)

    def deployed(self):
        if not self.fail_public:
            self.last_good = self.git("show", "HEAD:data/notams.json")
        return self.last_good

    def _git(self, cwd, *args, body=None):
        if args[0] == "push" and "--dry-run" not in args:
            self.push_attempts += 1
            if self.fail_push:
                raise PublicationError("GIT_DELIVERY_FAILED")
            if self.race:
                self.race -= 1
                weather = b"weather from concurrent commit" + b"!" * self.race
                (self.remote / "data/metars.json").write_bytes(weather)
                self.git("add", "data/metars.json")
                self.git("commit", "-m", "Concurrent weather update")
            result = super()._git(cwd, *args, body=body)
            self.pushes += 1
            if self.lose_ack:
                raise PublicationError("GIT_DELIVERY_FAILED")
            return result
        return super()._git(cwd, *args, body=body)

    def publish(self, *args, **kwargs):
        return super().publish(*args, **kwargs, wait_checks=self.wait_checks)


class Scenario:
    def __init__(self, parent):
        self.now = NOW
        self.store = synthetic_store(parent)
        self.delivery = LocalPages(Path(parent))
        self.operations = Operations(self.store, clock=lambda: self.now, delivery=self.delivery)
        execute_offline_cycle(
            self.store,
            mode="baseline",
            now=self.now,
            initial_records=[initial("BASELINE")],
            capture_started_utc="2026-01-02T11:59:00Z",
            activation_gates=dict.fromkeys(REQUIRED_ACTIVATION_GATES, True),
        )
        self.now += timedelta(minutes=3)
        self.watermark = self.operations.status()["watermark"]
        self.reopen()

    def reopen(self):
        self.operations = Operations(self.store, clock=lambda: self.now, delivery=self.delivery)

    def collect(self, transport, approval=None, credentials=CREDENTIALS):
        if approval is None:
            approval = self.operations.review_delta(self.watermark)["approval_sha256"]
        return self.operations.catch_up(
            self.watermark, approval, attest=True, credentials=credentials, transport=transport
        )

    def transport(self, *records):
        return Transport(self.store, envelope(list(records)), lambda: self.now)

    def first_publish(self):
        self.collect(self.transport(notice("NEW"), notice("NO-LOCAL", local=False)))
        review = self.operations.review_publication()
        return self.operations.publish_initial(review["approval_sha256"])

    def cycle(self, policy, transport):
        return self.operations.recurring(
            policy,
            policy["approval_sha256"],
            attest=True,
            credentials=CREDENTIALS,
            transport=transport,
        )


def offline_delivery_fixture():
    """Feed the browser suite the actual output bytes from an offline scheduled cycle."""
    with tempfile.TemporaryDirectory() as parent, patch("nms_operations.LEGACY", SYNTHETIC_LEGACY):
        scenario = Scenario(parent)
        scenario.first_publish()
        policy = scenario.operations.standing(1, 2, RELEASE)
        scenario.now += timedelta(hours=1)
        scenario.cycle(policy, scenario.transport())
        return scenario.delivery.deployed()


class OperationsTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.scenario = Scenario(temporary.name)
        legacy = patch("nms_operations.LEGACY", SYNTHETIC_LEGACY)
        legacy.start()
        self.addCleanup(legacy.stop)

    def test_read_only_guard_and_continuity(self):
        s = self.scenario
        approval = s.operations.review_delta(s.watermark)["approval_sha256"]
        self.assertFalse(s.operations.root.exists())
        self.assertEqual(s.operations.state(), EMPTY)
        t = s.transport(notice("NEW"))
        with self.assertRaisesRegex(PublicationError, "APPROVAL_MISMATCH"):
            s.collect(t, "0" * 64)
        with self.assertRaisesRegex(RefreshError, "INVALID_CREDENTIALS"):
            s.collect(t, approval, credentials={})
        self.assertEqual(t.requests, [])
        s.now = NOW - timedelta(hours=1)
        with self.assertRaisesRegex(RefreshError, "CLOCK_ROLLBACK"):
            s.collect(t, approval)
        s.now = NOW + timedelta(hours=24)
        with self.assertRaisesRegex(RefreshError, "DELTA_GAP"):
            s.collect(t, approval)
        self.assertEqual(t.requests, [])
        self.assertEqual(s.operations.status()["accounted_attempts"], 0)

    def test_window_is_rechecked_after_auth_and_raw_start_controls_overlap(self):
        s = self.scenario
        t = s.transport(notice("NEW"))
        t.slow_auth = lambda: setattr(s, "now", s.now + timedelta(seconds=37))
        result = s.collect(t)
        self.assertEqual(result["watermark"], (s.now - timedelta(seconds=1)).isoformat())
        self.assertEqual([item.stage for item in t.requests], ["auth", "delta"])
        with self.assertRaisesRegex(RefreshError, "BUDGET_WAIT"):
            s.collect(s.transport())
        self.assertEqual(s.operations.status()["accounted_calls"], 2)

    def test_continuity_expires_during_auth_without_sending_a_delta(self):
        s = self.scenario
        s.now = instant(s.watermark) + timedelta(hours=24, seconds=-2)
        transport = s.transport()
        transport.slow_auth = lambda: setattr(s, "now", s.now + timedelta(seconds=3))
        with self.assertRaisesRegex(RefreshError, "DELTA_GAP"):
            s.collect(transport)
        self.assertEqual([item.stage for item in transport.requests], ["auth"])
        self.assertEqual(s.operations.status()["watermark"], s.watermark)

    def test_failed_request_does_not_advance_and_interrupted_reservation_requires_attestation(self):
        s = self.scenario
        failed = s.transport()
        failed.fail_stage = "delta"
        with self.assertRaisesRegex(RefreshError, "^TRANSPORT_FAILED$"):
            s.collect(failed)
        self.assertEqual(s.operations.status()["watermark"], s.watermark)
        self.assertEqual(len(failed.requests), 2)
        s.now += timedelta(minutes=3)
        crashed = s.transport(notice("NEW"))
        crashed.crash_stage = "delta"
        with self.assertRaises(SystemExit):
            s.collect(crashed)
        s.reopen()
        self.assertIn("RECOVERY_REQUIRED", s.operations.status()["blockers"])
        review = s.operations.review_reset()
        with self.assertRaisesRegex(PublicationError, "ATTESTATION"):
            s.operations.reset_interruption(review["approval_sha256"], attest=False)
        s.operations.reset_interruption(review["approval_sha256"], attest=True)
        self.assertEqual(s.operations.status()["watermark"], s.watermark)
        self.assertIn("BUDGET_WAIT", s.operations.status()["blockers"])
        with s.store.review_connect() as db:
            self.assertEqual(
                db.execute(
                    "SELECT count(*) FROM attempts WHERE error='INTERRUPTED_UNCERTAIN'"
                ).fetchone(),
                (1,),
            )

    def test_concurrent_operator_process_cannot_enter(self):
        s = self.scenario
        script = (
            "from datetime import datetime; from nms_operations import Operations; "
            "from nms_refresh import Store; import sys; "
            "ops=Operations(Store(sys.argv[1],account='SYNTHETIC-ACCOUNT'),clock=datetime.now); "
            "with ops.lock(): pass"
        ).replace("; with", "\nwith")
        env = {
            **os.environ,
            "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "scripts/notam"),
        }
        import sys

        with s.operations.lock():
            result = subprocess.run(
                [sys.executable, "-B", "-c", script, str(s.store.root)],
                env=env,
                capture_output=True,
                check=False,
            )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b"OPERATOR_BUSY", result.stderr)

    def test_readiness_and_reservation_share_storage_requirement(self):
        s = self.scenario
        status = s.operations.status()
        required = status["capacity"]["storage_required_bytes"]
        transport = s.transport()
        with patch("nms_operations.shutil.disk_usage", return_value=SimpleNamespace(free=required)):
            self.assertTrue(s.operations.status()["capacity"]["storage_ready"])
        with patch(
            "nms_operations.shutil.disk_usage", return_value=SimpleNamespace(free=required - 1)
        ):
            self.assertFalse(s.operations.status()["capacity"]["storage_ready"])
            with self.assertRaisesRegex(RefreshError, "^PRIVATE_STORAGE_CAPACITY_UNAVAILABLE$"):
                s.collect(transport)
        self.assertEqual(transport.requests, [])
        self.assertEqual(s.operations.status()["accounted_attempts"], status["accounted_attempts"])

    def test_malformed_and_conflicting_response_preserve_last_accepted(self):
        s = self.scenario
        t = s.transport()

        def malformed(request, limit):
            if request.stage == "delta":
                return 200, {}, b'{"status":"Success","status":"Success","data":{"geojson":[]}}'
            return t(request, limit)

        with self.assertRaisesRegex(RefreshError, "INVALID_RESPONSE"):
            s.collect(malformed)
        self.assertEqual(s.operations.status()["watermark"], s.watermark)
        s.now += timedelta(minutes=3)
        s.collect(s.transport(notice("NEW")))
        accepted = s.operations.status()["watermark"]
        s.now += timedelta(minutes=3)
        s.watermark = accepted
        with self.assertRaisesRegex(RefreshError, "CONFLICT"):
            s.collect(s.transport(notice("NEW", text="SYNTHETIC CONFLICT")))
        self.assertEqual(s.operations.status()["watermark"], accepted)
        self.assertEqual(s.operations.status()["ledger_recovery"], "CONFLICT")

    def test_retained_conflict_requires_exact_preservation_and_commits_once(self):
        s = self.scenario
        prior = notice("SYNTHETIC-UNRESOLVED")
        incoming = notice("SYNTHETIC-UNRESOLVED", local=False)
        for item, cancelled in ((prior, "00:02:00Z"), (incoming, "00:01:00Z")):
            record = item["properties"]["coreNOTAMData"]["notam"]
            record.update(
                location="TEST", icaoLocation="ZZZZ", cancelationDate="2026-01-02T" + cancelled
            )
        incoming["geometry"] = {"type": "Point", "coordinates": [0, 0]}
        incoming["properties"]["coreNOTAMData"]["notam"]["lastUpdated"] = "2026-01-02T11:59:00.000Z"
        execute_offline_cycle(s.store, mode="delta", now=s.now, delta_payload=envelope([prior]))
        s.watermark = s.operations.status()["watermark"]
        s.now += timedelta(minutes=3)
        reserved = s.now
        t = s.transport(incoming, notice("SYNTHETIC-NEW"))
        with self.assertRaisesRegex(RefreshError, "CONFLICT"):
            s.collect(t)

        def read():
            with s.store.review_connect() as db:
                return s.store.load(db), tuple(
                    db.execute(f"SELECT * FROM {table}").fetchall()
                    for table in ("attempts", "calls", "responses")
                )

        before, rows = read()
        args = (rows[0][0][0], sha256(rows[2][0][3]), s.watermark)
        self.assertEqual(rows[0][0][-2:], ("FAILED_ACCOUNTED", "CONFLICT"))
        decision = s.operations.review_retained_delta(*args)
        self.assertEqual(
            (decision["status"], decision["error"]),
            ("OWNER_DECISION_REQUIRED", "CONFLICTING_UPDATE"),
        )
        with self.assertRaisesRegex(CandidateError, "CONFLICTING_UPDATE"):
            s.operations.review_retained_delta(*args, "0" * 64)
        with self.assertRaisesRegex(PublicationError, "APPROVAL_MISMATCH"):
            s.operations.review_retained_delta(args[0], "0" * 64, args[2])
        with self.assertRaisesRegex(PublicationError, "RECOVERY_ATTEMPT_MISMATCH"):
            s.operations.review_retained_delta("wrong-attempt", *args[1:])
        with self.assertRaisesRegex(PublicationError, "RECOVERY_BASELINE_OR_HOLD_CHANGED"):
            s.operations.review_retained_delta(*args[:2], "2026-01-02T11:58:00Z")
        args += (decision["unresolved_pair_sha256"],)
        review = s.operations.review_retained_delta(*args)
        self.assertEqual(review["status"], "REVIEW_ONLY")
        self.assertEqual(review["watermark"], (reserved - timedelta(seconds=1)).isoformat())
        self.assertEqual(review["audit"]["unresolved_revision_conflicts_preserved"], 1)
        self.assertEqual(read(), (before, rows))
        with self.assertRaisesRegex(PublicationError, "APPROVAL_MISMATCH"):
            s.operations.recover_retained_delta(*args, "0" * 64)

        def interrupted(db, state):
            save(db, state)
            raise KeyboardInterrupt()

        save = s.store.save
        with (
            patch.object(s.store, "save", side_effect=interrupted),
            self.assertRaises(KeyboardInterrupt),
        ):
            s.operations.recover_retained_delta(*args, review["approval_sha256"])
        self.assertEqual(read(), (before, rows))
        s.now += timedelta(hours=8)
        s.reopen()
        recovery = s.operations.recover_retained_delta(*args, review["approval_sha256"])
        self.assertEqual(recovery["status"], "ACCEPTED_PRIVATE_NOT_PUBLISHED")
        after, unchanged_rows = read()
        candidate = accepted_candidate(after)
        self.assertIsNone(after["recovery"])
        self.assertEqual(rows, unchanged_rows)
        self.assertEqual(candidate["unresolved_records"][0]["original_feature"], prior)
        self.assertEqual(
            candidate["unresolved_revision_conflicts"][0]["incoming"]["original_feature"], incoming
        )
        self.assertNotIn("SYNTHETIC-UNRESOLVED", candidate["catalog"])
        self.assertIn("SYNTHETIC-NEW", candidate["catalog"])
        self.assertEqual(s.operations.review_publication()["manifest"], review["manifest"])
        self.assertEqual(
            s.operations.recover_retained_delta(*args, review["approval_sha256"])["status"],
            "ALREADY_RECOVERED",
        )
        self.assertEqual(read(), (after, rows))
        self.assertEqual(s.delivery.pushes, 0)

    def test_initial_snapshot_conflict_and_approval_bind_exact_bytes(self):
        s = self.scenario
        s.collect(s.transport(notice("NEW")))
        review = s.operations.review_publication()
        self.assertEqual(review["airports"], 130)
        staged = s.operations.stage_review(review["manifest"]["sha256"])
        body = Path(staged["path"]).read_bytes()
        self.assertEqual(sha256(body), review["manifest"]["sha256"])
        self.assertEqual(
            json.loads(body)["airports"]["KMEM"]["notices"][-1]["formatted_texts"][0]["text"],
            LOCAL_TEXT,
        )
        with self.assertRaisesRegex(PublicationError, "APPROVAL_MISMATCH"):
            s.operations.publish_initial("0" * 64)
        with self.assertRaisesRegex(PublicationError, "OLDER_OR_CONFLICTING"):
            different = body.replace(b"lighting", b"lighting-conflict")
            manifest = {**review["manifest"], "bytes": len(different), "sha256": sha256(different)}
            s.operations._stage(different, manifest)
        self.assertEqual(Path(staged["path"]).read_bytes(), body)
        self.assertEqual(s.delivery.pushes, 0)

    def test_recurring_retained_conflict_recovers_existing_publication(self):
        s = self.scenario
        s.first_publish()
        policy = s.operations.standing(1, 2, RELEASE)
        previous = notice("SYNTHETIC-OFF-CATALOG")
        previous["properties"]["coreNOTAMData"]["notam"].update(
            location="TEST", icaoLocation="ZZZZ"
        )
        incoming = json.loads(json.dumps(previous))
        incoming["geometry"] = {"type": "Point", "coordinates": [0, 0]}
        s.now += timedelta(hours=1)
        verified = s.cycle(policy, s.transport(previous))
        s.now += timedelta(hours=1)
        failed = s.transport(incoming, notice("SYNTHETIC-NEW"))
        with self.assertRaisesRegex(RefreshError, "^CONFLICT$"):
            s.cycle(policy, failed)
        s.reopen()

        def history():
            with s.store.review_connect() as db:
                return tuple(
                    db.execute(f"SELECT * FROM {table} ORDER BY 1, 2").fetchall()
                    for table in ("attempts", "calls", "responses")
                )

        rows = history()
        state = s.operations.status()
        attempt = next(row[0] for row in rows[0] if row[-2:] == ("FAILED_ACCOUNTED", "CONFLICT"))
        body = next(row[3] for row in rows[2] if row[:2] == (attempt, "delta"))
        args = (attempt, sha256(body), state["watermark"])
        with self.assertRaisesRegex(PublicationError, "RECOVERY_REQUIRED"):
            s.operations.recover_publication(policy["approval_sha256"])
        decision = s.operations.review_retained_delta(*args)
        self.assertEqual(decision["status"], "OWNER_DECISION_REQUIRED")
        args += (decision["unresolved_pair_sha256"],)
        review = s.operations.review_retained_delta(*args)
        approval = review["approval_sha256"]
        self.assertEqual(review["recurring_publication"]["publication_freshness_hours"], 2)
        self.assertEqual(s.operations.status(), state)

        ops = state["publication"]
        changed = {**ops, "verified": {**ops["verified"], "git_commit": "3" * 40}}
        review_candidate = s.operations._review_retained_delta

        def change_after_review(*args):
            checked = review_candidate(*args)
            s.operations._save(changed)
            return checked

        with patch.object(s.operations, "_review_retained_delta", side_effect=change_after_review):
            with self.assertRaisesRegex(PublicationError, "RECOVERY_EVIDENCE_CHANGED"):
                s.operations.recover_retained_delta(*args, approval)
        s.operations._save(ops)
        self.assertEqual(s.operations.status(), state)
        mismatched = {
            **ops,
            "pending": {**ops["pending"], "prior_watermark": "2026-01-02T11:58:00Z"},
        }
        s.operations._save(mismatched)
        with self.assertRaisesRegex(PublicationError, "RECOVERY_PUBLICATION_MISMATCH"):
            s.operations.review_retained_delta(*args)
        s.operations._save(ops)

        recovered = s.operations.recover_retained_delta(*args, approval)
        self.assertEqual(recovered["status"], "ACCEPTED_PRIVATE_NOT_PUBLISHED")
        self.assertEqual(s.operations.state(), ops)
        self.assertEqual(s.operations.verify_publication(), verified)
        self.assertEqual(history(), rows)
        s.reopen()
        s.operations._save(changed)
        with self.assertRaisesRegex(PublicationError, "RECOVERY_PUBLICATION_MISMATCH"):
            s.operations.recover_publication(policy["approval_sha256"])
        s.operations._save(ops)
        s.delivery.fail_public = True
        with self.assertRaises(PublicationError):
            s.operations.recover_publication(policy["approval_sha256"])
        s.delivery.fail_public = False
        s.reopen()
        delivered = s.operations.recover_publication(policy["approval_sha256"])
        self.assertEqual(delivered["status"], "PUBLIC_DIGEST_VERIFIED")
        self.assertEqual(delivered["sha256"], review["manifest"]["sha256"])
        self.assertEqual(delivered["standing_anchor"], policy["initial_verified_sha256"])
        self.assertEqual(s.operations.standing(1, 2, RELEASE), policy)
        self.assertIsNone(s.operations.state()["pending"])
        self.assertEqual(history(), rows)
        self.assertEqual(len(failed.requests), 2)
        self.assertEqual(s.delivery.pushes, 3)
        self.assertEqual(
            s.operations.recover_retained_delta(*args, approval)["status"], "ALREADY_RECOVERED"
        )

    def test_recurring_retained_size_limit_recovers_without_new_requests(self):
        s = self.scenario
        s.first_publish()
        policy = s.operations.standing(1, 2, RELEASE, isolate_revision_conflicts=True)
        s.now += timedelta(hours=1)
        failed = s.transport(notice("SYNTHETIC-SIZE-RECOVERY"))
        with patch("nms_engine.reconcile_delta", side_effect=CandidateError("OUTPUT_LIMIT")):
            with self.assertRaisesRegex(RefreshError, "^CANDIDATE_SIZE_LIMIT$"):
                s.cycle(policy, failed)
        prior = s.operations.status()
        with s.store.review_connect() as db:
            attempt = db.execute(
                "SELECT id FROM attempts WHERE error='CANDIDATE_SIZE_LIMIT'"
            ).fetchone()[0]
            body = db.execute("SELECT body FROM responses WHERE attempt=?", (attempt,)).fetchone()[
                0
            ]
        args = (attempt, sha256(body), prior["watermark"])
        with self.assertRaisesRegex(PublicationError, "RECOVERY_PUBLICATION_MISMATCH"):
            s.operations.review_retained_delta(*args)
        review = s.operations.review_retained_delta(*args, isolate=True)
        self.assertEqual(review["failure"], "CANDIDATE_SIZE_LIMIT")
        self.assertEqual(s.operations.status(), prior)
        s.operations.recover_retained_delta(*args, None, review["approval_sha256"], isolate=True)
        current = s.operations.status()
        self.assertIsNone(current["ledger_recovery"])
        self.assertEqual(current["watermark"], review["watermark"])
        for key in ("accounted_attempts", "accounted_calls", "retained_responses"):
            self.assertEqual(current[key], prior[key])
        state, _ = s.operations._ledger()
        self.assertTrue(state["production_candidate_b64"].startswith(COMPACT_PREFIX))
        self.assertEqual(
            current["capacity"]["candidate_raw_bytes"], review["capacity"]["candidate_raw_bytes"]
        )
        self.assertEqual(accepted_candidate(state)["watermark"], review["watermark"])
        corrupted = {**state, "production_candidate_b64": "zlib:AAAA"}
        with self.assertRaisesRegex(CandidateError, "STORE_STATE_INVALID"):
            accepted_candidate(corrupted)
        with self.assertRaisesRegex(PublicationError, "APPROVAL_MISMATCH"):
            s.operations.recover_publication(policy["approval_sha256"])
        delivered = s.operations.recover_publication(review["publication_approval_sha256"])
        self.assertEqual(delivered["sha256"], review["manifest"]["sha256"])
        self.assertIsNone(s.operations.state()["pending"])
        self.assertEqual(len(failed.requests), 2)
        self.assertEqual(
            s.operations.recover_retained_delta(
                *args, None, review["approval_sha256"], isolate=True
            )["status"],
            "ALREADY_RECOVERED",
        )

    def test_c070_conflicts_are_quarantined_atomically_and_remain_withheld(self):
        s = self.scenario
        s.first_publish()
        strict = s.operations.standing(1, 2, RELEASE)
        policy = s.operations.standing(1, 2, RELEASE, isolate_revision_conflicts=True)
        self.assertNotEqual(policy["approval_sha256"], strict["approval_sha256"])
        previous = notice("SYNTHETIC-KLIT")
        previous["properties"]["coreNOTAMData"]["notam"].update(
            location="LIT",
            icaoLocation="KLIT",
            coordinates="SYNTHETIC-A",
            effectiveStart="2026-01-02T12:00:00Z",
            effectiveEnd="2026-01-03T12:00:00Z",
            issued="2026-01-02T11:30:00Z",
            purpose="N",
            radius="1",
        )
        incoming = json.loads(json.dumps(previous))
        incoming["properties"]["coreNOTAMData"]["notam"].update(
            coordinates="SYNTHETIC-B",
            effectiveStart="2026-01-02T12:01:00Z",
            effectiveEnd="2026-01-03T12:01:00Z",
            issued="2026-01-02T11:31:00Z",
            lastUpdated="2026-01-02T11:59:00+00:00",
            purpose="NB",
            radius="2",
        )
        second = notice("SYNTHETIC-SECOND")
        alternate = json.loads(json.dumps(second))
        alternate["properties"]["coreNOTAMData"]["notam"].update(
            location="ORD", icaoLocation="KLIT"
        )
        s.now += timedelta(hours=1)
        prior_transport = s.transport(previous)
        s.cycle(strict, prior_transport)
        s.now += timedelta(hours=1)
        failed = s.transport(incoming, second, alternate, notice("SYNTHETIC-UNAFFECTED"))
        with self.assertRaisesRegex(RefreshError, "^CONFLICT$"):
            s.cycle(strict, failed)

        def read():
            with s.store.review_connect() as db:
                return s.store.load(db), tuple(
                    db.execute(f"SELECT * FROM {table} ORDER BY 1, 2").fetchall()
                    for table in ("attempts", "calls", "responses")
                )

        prior, history = read()
        attempt = next(row[0] for row in history[0] if row[-2:] == ("FAILED_ACCOUNTED", "CONFLICT"))
        args = (attempt, sha256(encode(failed.payload)), prior["watermark"], None)
        review = s.operations.review_retained_delta(*args, isolate=True)
        self.assertEqual(review["incomplete_airports"], ["KLIT", "KMEM", "KORD"])
        self.assertEqual(review["audit"]["quarantined_identities_added"], 2)

        save = s.store.save

        def interrupted(db, state):
            save(db, state)
            raise SystemExit("SYNTHETIC INTERRUPTION")

        with patch.object(s.store, "save", side_effect=interrupted):
            with self.assertRaisesRegex(SystemExit, "SYNTHETIC INTERRUPTION"):
                s.operations.recover_retained_delta(*args, review["approval_sha256"], isolate=True)
        self.assertEqual(read(), (prior, history))
        s.reopen()
        original_now = s.now
        s.now = instant(review["lookback_expires_utc"])
        with self.assertRaisesRegex(PublicationError, "DELTA_GAP"):
            s.operations.recover_retained_delta(*args, review["approval_sha256"], isolate=True)
        self.assertEqual(read(), (prior, history))
        s.now = original_now
        recovery = s.operations.recover_retained_delta(
            *args, review["approval_sha256"], isolate=True
        )
        state, after = read()
        candidate = accepted_candidate(state)
        quarantine = candidate["revision_quarantine"]
        self.assertEqual(after, history)
        self.assertEqual(state["watermark"], recovery["watermark"])
        self.assertIn("SYNTHETIC-UNAFFECTED", candidate["catalog"])
        self.assertEqual(
            [
                item["record"]["original_feature"]
                for item in quarantine["SYNTHETIC-KLIT"]["observations"]
            ],
            [previous, incoming],
        )
        self.assertEqual(
            [item["response_sha256"] for item in quarantine["SYNTHETIC-KLIT"]["observations"]],
            [sha256(encode(prior_transport.payload)), args[1]],
        )
        s.reopen()
        repeated = s.operations.recover_retained_delta(
            *args, review["approval_sha256"], isolate=True
        )
        self.assertEqual(repeated["status"], "ALREADY_RECOVERED")
        with self.assertRaisesRegex(PublicationError, "APPROVAL_MISMATCH"):
            s.operations.recover_publication(strict["approval_sha256"])
        s.operations.recover_publication(review["publication_approval_sha256"])
        snapshot = json.loads(s.delivery.deployed())
        self.assertEqual(len(snapshot["airports"]), 130)
        self.assertEqual(snapshot["airports"]["KLIT"]["notices"], [])
        self.assertEqual(
            snapshot["airports"]["KLIT"]["warning"], "Incomplete — conflicting FAA record withheld."
        )
        self.assertEqual(snapshot["airports"]["KJFK"]["completeness"], "UNKNOWN")
        self.assertNotIn("SYNTHETIC-SECOND", s.delivery.deployed().decode())

        s.now += timedelta(hours=1)
        s.cycle(policy, s.transport(previous, incoming, alternate, second))
        self.assertEqual(accepted_candidate(read()[0])["revision_quarantine"], quarantine)
        s.reopen()
        s.now += timedelta(hours=1)
        latest = notice("SYNTHETIC-KLIT", updated="2026-01-02T14:59:00Z")
        latest["properties"]["coreNOTAMData"]["notam"].update(location="JFK", icaoLocation="KJFK")
        fresh_a = notice("SYNTHETIC-THIRD")
        fresh_b = notice("SYNTHETIC-THIRD", text="SYNTHETIC ALTERNATE")
        s.cycle(policy, s.transport(latest, fresh_a, fresh_b))
        state, _ = read()
        candidate = accepted_candidate(state)
        self.assertNotIn("SYNTHETIC-KLIT", candidate["catalog"])
        self.assertIn("SYNTHETIC-THIRD", candidate["revision_quarantine"])
        self.assertEqual(
            json.loads(s.delivery.deployed())["airports"]["KJFK"]["completeness"], "INCOMPLETE"
        )

    def test_recurring_legacy_hold_recovers_with_private_preservation_enabled(self):
        s = self.scenario
        s.first_publish()
        policy = s.operations.standing(1, 2, RELEASE, preserve_non_c070_conflicts=True)
        s.now += timedelta(hours=1)
        started = s.now
        received = started + timedelta(seconds=17)
        incoming = notice("SYNTHETIC-RECOVERY")
        transport = s.transport(incoming)

        def delayed_response(request, maximum):
            response = transport(request, maximum)
            if request.stage == "delta":
                s.now = received
            return response

        # Simulate the old collector mislabeling a local candidate failure.
        with patch("nms_engine.reconcile_delta", side_effect=RefreshError("CONFLICT")):
            with self.assertRaisesRegex(RefreshError, "^CONFLICT$"):
                s.cycle(policy, delayed_response)

        with s.store.review_connect() as db:
            attempt, body = db.execute(
                "SELECT attempt,body FROM responses ORDER BY at DESC"
            ).fetchone()
        args = (attempt, sha256(body), s.operations.status()["watermark"], None)
        s.now += timedelta(hours=2)
        s.reopen()
        state = s.operations.status()
        public_before = s.delivery.deployed()
        review = s.operations.review_retained_delta(*args)
        self.assertEqual(review["received_utc"], received.isoformat())
        self.assertEqual(review["watermark"], (started - timedelta(seconds=1)).isoformat())
        self.assertEqual(review["recurring_publication"]["publication_freshness_hours"], 2)
        self.assertEqual(instant(review["manifest"]["retrieved_utc"]), received)
        self.assertEqual(s.operations.status(), state)

        approval = review["approval_sha256"]
        with self.assertRaisesRegex(PublicationError, "APPROVAL_MISMATCH"):
            s.operations.recover_retained_delta(*args, policy["approval_sha256"])
        ops = s.operations.state()
        for fields in (
            {"preserve_non_c070_conflicts": 1},
            {"preserve_non_c070_conflicts": False},
            {"release_commit": "3" * 40},
            {"store_account_sha256": "0" * 64},
            {"standalone_initial_load": 0},
        ):
            with self.subTest(fields=fields):
                pending = {**ops["pending"], "policy": {**policy, **fields}}
                s.operations._save({**ops, "pending": pending})
                with self.assertRaisesRegex(PublicationError, "RECOVERY_PUBLICATION_MISMATCH"):
                    s.operations.review_retained_delta(*args)
        s.operations._save(ops)
        result = s.operations.recover_retained_delta(*args, approval)
        self.assertEqual(result["status"], "ACCEPTED_PRIVATE_NOT_PUBLISHED")
        self.assertEqual(
            s.operations.recover_retained_delta(*args, approval)["status"], "ALREADY_RECOVERED"
        )
        self.assertEqual(instant(s.operations.status()["retrieved_utc"]), received)
        self.assertEqual(s.delivery.deployed(), public_before)
        self.assertEqual(s.delivery.pushes, 1)
        delivered = s.operations.recover_publication(policy["approval_sha256"])
        self.assertEqual(delivered["sha256"], review["manifest"]["sha256"])
        self.assertEqual(len(transport.requests), 2)

    def test_retained_recovery_cannot_auto_resume_or_push_at_its_cursor_deadline(self):
        s = self.scenario
        previous = s.first_publish()
        policy = s.operations.standing(
            1, 2, RELEASE, preserve_non_c070_conflicts=True, resume_staged_publication=True
        )
        s.now += timedelta(hours=1)
        transport = s.transport(notice("SYNTHETIC-RECOVERY"))
        with patch("nms_engine.reconcile_delta", side_effect=RefreshError("CONFLICT")):
            with self.assertRaisesRegex(RefreshError, "^CONFLICT$"):
                s.cycle(policy, transport)
        with s.store.review_connect() as db:
            attempt, body = db.execute(
                "SELECT attempt,body FROM responses ORDER BY at DESC"
            ).fetchone()
        args = (attempt, sha256(body), s.operations.status()["watermark"], None)
        review = s.operations.review_retained_delta(*args)
        s.operations.recover_retained_delta(*args, review["approval_sha256"])
        s.delivery.fail_push = True
        with self.assertRaisesRegex(PublicationError, "GIT_DELIVERY_FAILED"):
            s.operations.recover_publication(policy["approval_sha256"])
        s.delivery.fail_push = False
        with self.assertRaisesRegex(PublicationError, "RECOVERY_PUBLICATION_MISMATCH"):
            s.cycle(policy, transport)
        with s.store.connect() as db, s.store.transaction(db):
            db.execute("UPDATE responses SET body=? WHERE attempt=?", (body[:-1] + b"!", attempt))
        with self.assertRaisesRegex(PublicationError, "APPROVAL_MISMATCH"):
            s.operations.recover_publication(policy["approval_sha256"])
        with s.store.connect() as db, s.store.transaction(db):
            db.execute("UPDATE responses SET body=? WHERE attempt=?", (body, attempt))
        s.now = instant(review["lookback_expires_utc"])
        with self.assertRaisesRegex(PublicationError, "PENDING_PUBLICATION_EXPIRED"):
            s.operations.recover_publication(policy["approval_sha256"])
        self.assertEqual(s.delivery.push_attempts, 2)
        self.assertEqual(s.operations.state()["verified"]["sha256"], previous["sha256"])
        self.assertEqual(len(transport.requests), 2)

    def test_candidate_diagnostics_reach_launcher_ledger_and_pending_operation(self):
        detail = "SYNTHETIC PRIVATE TEXT /private/path synthetic-secret"

        def reconcile_with_bad_archive(prior, payload, **options):
            prior["unresolved_revision_conflicts"] = [{"pair_sha256": "0" * 64}]
            return reconcile_delta(prior, payload, **options)

        def reconcile_with_unserializable_feature(prior, payload, **options):
            payload["data"]["geojson"][0]["synthetic_field"] = "\ud800"
            return reconcile_delta(prior, payload, **options)

        def reconcile_with_small_byte_limit(prior, payload, **options):
            options["max_bytes"] = 1
            return reconcile_delta(prior, payload, **options)

        cases = (
            ("invalid record", "INVALID_CANDIDATE", None, {}),
            ("bad archive", "INVALID_CANDIDATE", reconcile_with_bad_archive, notice("NEW")),
            (
                "record limit",
                "CANDIDATE_SIZE_LIMIT",
                partial(reconcile_delta, max_records=0),
                notice("NEW"),
            ),
            (
                "byte limit",
                "CANDIDATE_SIZE_LIMIT",
                reconcile_with_small_byte_limit,
                notice("NEW"),
            ),
            (
                "serialization",
                "CANDIDATE_SERIALIZATION_FAILED",
                reconcile_with_unserializable_feature,
                notice("SERIALIZE"),
            ),
            ("memory", "RESOURCE_EXHAUSTED", MemoryError(detail), notice("NEW")),
            ("disk", "RESOURCE_EXHAUSTED", OSError(errno.ENOSPC, detail), notice("NEW")),
            ("unexpected", "INTERNAL_ERROR", RuntimeError(detail), notice("NEW")),
            (
                "unclassified candidate error",
                "INTERNAL_ERROR",
                CandidateError(detail),
                notice("NEW"),
            ),
            (
                "cross-format conflict",
                "CONFLICT",
                None,
                notice("BASELINE", updated="2026-11-16T12:54:00Z"),
            ),
            ("C070 conflict", "CONFLICT", None, notice("NEW", text="SYNTHETIC C070 CONFLICT")),
        )
        for label, expected, effect, record in cases:
            with self.subTest(case=label), tempfile.TemporaryDirectory() as parent:
                s = Scenario(parent)
                verified = s.first_publish()
                private_before = s.store.snapshot()
                public_before = s.delivery.deployed()
                old = s.operations.status()
                policy = s.operations.standing(1, 2, RELEASE, preserve_non_c070_conflicts=True)
                s.now += timedelta(hours=1)
                transport = s.transport(record)
                argv = [
                    "nms_operations.py",
                    "--store",
                    str(s.store.root),
                    "--account",
                    s.store.account,
                    "cycle",
                    "--release-commit",
                    RELEASE,
                    "--initial-sha256",
                    verified["sha256"],
                    "--interval-hours",
                    "1",
                    "--freshness-hours",
                    "2",
                    "--preserve-non-c070-conflicts",
                    "--external-history-attested",
                    "--approve",
                    policy["approval_sha256"],
                ]
                stderr = StringIO()
                with (
                    patch("nms_engine.reconcile_delta", side_effect=effect or reconcile_delta),
                    patch("nms_operations.verify_release"),
                    patch("nms_operations.Operations", return_value=s.operations),
                    patch("nms_operations.HTTPAdapter", return_value=transport),
                    patch(
                        "nms_operations.os.environ.get",
                        side_effect=lambda key: {
                            "FAA_NMS_CLIENT_ID": CREDENTIALS["client_id"],
                            "FAA_NMS_CLIENT_SECRET": CREDENTIALS["client_secret"],
                        }.get(key),
                    ),
                    patch("sys.argv", argv),
                    redirect_stderr(stderr),
                    self.assertRaises(SystemExit) as exit_result,
                ):
                    main()
                self.assertEqual(exit_result.exception.code, 1)
                self.assertEqual(stderr.getvalue(), expected + "\n")
                s.reopen()
                status = s.operations.status()
                self.assertEqual(status["latest_attempt_error"], expected)
                self.assertEqual(status["latest_attempt_status"], "FAILED_ACCOUNTED")
                self.assertEqual(status["ledger_recovery"], expected)
                self.assertEqual(status["watermark"], old["watermark"])
                self.assertEqual(status["accounted_attempts"], old["accounted_attempts"] + 1)
                self.assertEqual(status["accounted_calls"], old["accounted_calls"] + 2)
                self.assertEqual(status["retained_responses"], old["retained_responses"] + 1)
                with s.store.review_connect() as db:
                    attempt, code, stored = db.execute(
                        "SELECT a.id,a.error,r.body FROM attempts a JOIN responses r ON a.id=r.attempt "
                        "WHERE a.status='FAILED_ACCOUNTED'"
                    ).fetchone()
                self.assertEqual(code, expected)
                if expected != "CONFLICT":
                    recovery_error = (
                        "RECOVERY_PUBLICATION_MISMATCH"
                        if expected == "CANDIDATE_SIZE_LIMIT"
                        else "RECOVERY_ATTEMPT_MISMATCH"
                    )
                    with self.assertRaisesRegex(PublicationError, recovery_error):
                        s.operations.review_retained_delta(
                            attempt, sha256(stored), old["watermark"]
                        )
                self.assertEqual(status["publication"]["verified"], old["publication"]["verified"])
                self.assertEqual(status["publication"]["pending"]["policy"], policy)
                with self.assertRaisesRegex(PublicationError, "RECOVERY_REQUIRED"):
                    s.cycle(policy, transport)
                self.assertEqual(
                    [request.stage for request in transport.requests], ["auth", "delta"]
                )
                self.assertEqual(s.store.snapshot(), private_before)
                self.assertEqual(s.delivery.deployed(), public_before)
                self.assertEqual(sha256(public_before), verified["sha256"])

    def test_interrupt_during_acceptance_preserves_publication_and_reservation(self):
        s = self.scenario
        verified = s.first_publish()
        old = s.operations.status()
        public_before = s.delivery.deployed()
        private_before = s.store.snapshot()
        policy = s.operations.standing(1, 2, RELEASE)
        s.now += timedelta(hours=1)
        transport = s.transport(notice("SYNTHETIC-INTERRUPTED"))
        save = s.store.save

        def interrupt_acceptance(db, state):
            save(db, state)
            if state["watermark"] != old["watermark"]:
                raise KeyboardInterrupt()

        with patch.object(s.store, "save", side_effect=interrupt_acceptance):
            with self.assertRaises(KeyboardInterrupt):
                s.cycle(policy, transport)
        s.reopen()
        status = s.operations.status()
        self.assertEqual(status["watermark"], old["watermark"])
        self.assertEqual(status["latest_attempt_status"], "IO_RESERVED")
        self.assertIsNotNone(status["active_attempt"])
        self.assertEqual(status["accounted_attempts"], old["accounted_attempts"] + 1)
        self.assertEqual(status["accounted_calls"], old["accounted_calls"] + 2)
        self.assertEqual(status["retained_responses"], old["retained_responses"] + 1)
        self.assertEqual(status["publication"]["verified"], old["publication"]["verified"])
        self.assertEqual(status["publication"]["pending"]["policy"], policy)
        self.assertEqual(s.store.snapshot(), private_before)
        self.assertEqual(s.delivery.deployed(), public_before)
        self.assertEqual(sha256(public_before), verified["sha256"])
        with self.assertRaisesRegex(PublicationError, "RECOVERY_REQUIRED"):
            s.cycle(policy, transport)
        self.assertEqual(len(transport.requests), 2)

    def test_opt_in_recurring_private_conflicts_and_replays(self):
        s = self.scenario
        s.first_publish()
        policy = s.operations.standing(1, 2, RELEASE, preserve_non_c070_conflicts=True)
        old_policy = s.operations.standing(1, 2, RELEASE)
        self.assertNotEqual(policy["approval_sha256"], old_policy["approval_sha256"])
        from nms_operations import task_configuration

        self.assertIn(
            "--preserve-non-c070-conflicts", task_configuration(s.store, policy)["arguments"]
        )
        self.assertNotIn(
            "--preserve-non-c070-conflicts", task_configuration(s.store, old_policy)["arguments"]
        )
        tampered = {**old_policy, "preserve_non_c070_conflicts": True}
        forbidden = s.transport()
        with self.assertRaisesRegex(PublicationError, "APPROVAL_MISMATCH"):
            s.cycle(tampered, forbidden)
        self.assertEqual(forbidden.requests, [])
        previous = notice("SYNTHETIC-PRIVATE-A")
        previous["properties"]["coreNOTAMData"]["notam"].update(
            location="TEST", icaoLocation="ZZZZ"
        )
        incoming = json.loads(json.dumps(previous))
        incoming["geometry"] = {"type": "Point", "coordinates": [0, 0]}
        other = json.loads(json.dumps(previous))
        other["properties"]["coreNOTAMData"]["notam"]["id"] = "SYNTHETIC-PRIVATE-B"
        other_variant = json.loads(json.dumps(other))
        other_variant["geometry"] = incoming["geometry"]
        s.now += timedelta(hours=1)
        s.cycle(policy, s.transport(previous))
        s.now += timedelta(hours=1)
        transport = s.transport(incoming, other_variant, other, notice("SYNTHETIC-PUBLIC"))
        delivered = s.cycle(policy, transport)
        self.assertEqual(delivered["status"], "PUBLIC_DIGEST_VERIFIED")
        self.assertEqual(len(transport.requests), 2)
        self.assertEqual(s.operations.verify_publication(), delivered)
        self.assertNotIn(b"SYNTHETIC-PRIVATE", s.delivery.deployed())
        with s.store.review_connect() as db:
            state = s.store.load(db)
            candidate = accepted_candidate(state)
        evidence = candidate["unresolved_revision_conflicts"]
        self.assertEqual(len(evidence), 2)
        self.assertEqual(
            candidate["delta_candidate"]["audit"]["unresolved_revision_conflicts_preserved"], 2
        )
        self.assertIsNone(state["recovery"])
        self.assertIsNone(s.operations.state()["pending"])
        s.reopen()
        s.now += timedelta(hours=1)
        transport = s.transport(other, previous, other_variant, incoming, incoming)
        s.cycle(policy, transport)
        self.assertEqual(len(transport.requests), 2)
        with s.store.review_connect() as db:
            accepted = accepted_candidate(s.store.load(db))
        self.assertEqual(accepted["unresolved_revision_conflicts"], evidence)
        self.assertEqual(
            accepted["delta_candidate"]["audit"]["unresolved_revision_conflicts_preserved"], 0
        )

        associated = json.loads(json.dumps(incoming))
        associated["properties"]["coreNOTAMData"]["notam"].update(
            location="MEM", icaoLocation="KMEM"
        )
        s.now += timedelta(hours=1)
        eligible = json.loads(json.dumps(other))
        eligible["properties"]["coreNOTAMData"]["notam"]["id"] = "SYNTHETIC-PRIVATE-C"
        eligible_variant = json.loads(json.dumps(eligible))
        eligible_variant["geometry"] = incoming["geometry"]
        transport = s.transport(eligible, eligible_variant, associated)
        with self.assertRaisesRegex(RefreshError, "^CONFLICT$"):
            s.cycle(policy, transport)
        self.assertEqual(len(transport.requests), 2)
        self.assertEqual(s.operations.status()["ledger_recovery"], "CONFLICT")
        with s.store.review_connect() as db:
            self.assertEqual(accepted_candidate(s.store.load(db)), accepted)

    def test_two_weather_advances_rebuild_only_the_snapshot_on_latest_tree(self):
        s = self.scenario
        s.first_publish()
        policy = s.operations.standing(1, 2, RELEASE)
        s.now += timedelta(hours=1)
        t = s.transport(notice("SYNTHETIC-NEW"))
        s.delivery.race = 2
        result = s.cycle(policy, t)
        self.assertEqual(s.delivery.push_attempts, 4)
        self.assertEqual(s.delivery.pushes, 2)
        self.assertEqual([r.stage for r in t.requests], ["auth", "delta"])
        self.assertEqual(result["sha256"], sha256(s.delivery.deployed()))
        self.assertEqual(s.delivery.git("rev-parse", "HEAD").strip().decode(), result["git_commit"])
        self.assertEqual(
            s.delivery.git("diff", "--name-only", "HEAD^", "HEAD").splitlines(),
            [b"data/notams.json"],
        )
        self.assertEqual(
            s.delivery.git("show", "HEAD:data/metars.json"), b"weather from concurrent commit"
        )
        self.assertIsNone(s.operations.state()["pending"])

    def test_unchanged_ref_stops_and_lost_ack_verifies_without_duplicate_push(self):
        s = self.scenario
        s.first_publish()
        policy = s.operations.standing(1, 2, RELEASE)
        s.now += timedelta(hours=1)
        t = s.transport()
        s.delivery.fail_push = True
        with self.assertRaisesRegex(PublicationError, "GIT_DELIVERY_FAILED"):
            s.cycle(policy, t)
        self.assertEqual(s.delivery.push_attempts, 2)
        s.delivery.fail_push = False
        s.delivery.lose_ack = True
        result = s.operations.recover_publication(policy["approval_sha256"])
        self.assertEqual(s.delivery.push_attempts, 3)
        self.assertEqual(result["sha256"], sha256(s.delivery.deployed()))
        self.assertEqual([r.stage for r in t.requests], ["auth", "delta"])

    def delayed_pages_update(self, filename):
        s = self.scenario
        self.previous = s.first_publish()
        self.policy = s.operations.standing(1, 2, RELEASE)
        s.now += timedelta(hours=1)
        pages = s.delivery
        pages.wait_checks = 3
        pages.fail_public = True
        self.transport = s.transport()
        self.waits = []

        def deploy_then_advance(seconds):
            self.waits.append(seconds)
            pages.last_good = pages.git("show", "HEAD:data/notams.json")
            (pages.remote / "data" / filename).write_bytes(b"concurrent change")
            pages.git("add", "data/" + filename)
            pages.git("commit", "-m", "Concurrent source update during deployment")

        pages.wait = deploy_then_advance
        return s.cycle(self.policy, self.transport)

    def test_delayed_pages_accepts_later_weather_commit_with_exact_candidate(self):
        result = self.delayed_pages_update("metars.json")
        pages = self.scenario.delivery
        self.assertEqual(self.waits, [20])
        self.assertEqual(pages.push_attempts, 2)
        self.assertEqual(result["git_commit"], pages.git("rev-parse", "HEAD").strip().decode())
        self.assertEqual(sha256(pages.last_good), result["sha256"])

    def test_delayed_pages_does_not_verify_candidate_replaced_in_git(self):
        with self.assertRaisesRegex(PublicationError, "PUBLIC_DIGEST_MISMATCH"):
            self.delayed_pages_update("notams.json")
        s = self.scenario
        ops = s.operations.state()
        self.assertEqual(self.waits, [20])
        self.assertEqual(sha256(s.delivery.last_good), ops["pending"]["manifest"]["sha256"])
        self.assertEqual(ops["verified"]["sha256"], self.previous["sha256"])
        self.assertEqual(s.delivery.git("show", "HEAD:data/notams.json"), b"concurrent change")
        self.assertEqual(s.delivery.push_attempts, 2)
        self.assertEqual([r.stage for r in self.transport.requests], ["auth", "delta"])

    def test_concurrent_notam_change_is_never_overwritten(self):
        s = self.scenario
        previous = s.first_publish()
        policy = s.operations.standing(1, 2, RELEASE)
        s.now += timedelta(hours=1)
        commit = s.delivery._commit

        def compete(*args):
            candidate = commit(*args)
            (s.delivery.remote / "data/notams.json").write_bytes(b"competing NOTAM source")
            s.delivery.git("add", "data/notams.json")
            s.delivery.git("commit", "-m", "Concurrent NOTAM change")
            return candidate

        with patch.object(s.delivery, "_commit", side_effect=compete):
            with self.assertRaisesRegex(PublicationError, "PUBLIC_DIGEST_MISMATCH"):
                s.cycle(policy, s.transport())
        self.assertEqual(s.delivery.deployed(), b"competing NOTAM source")
        self.assertEqual(s.delivery.push_attempts, 2)
        self.assertEqual(s.operations.state()["verified"]["sha256"], previous["sha256"])
        self.assertIsNotNone(s.operations.state()["pending"])

    def test_github_race_and_failed_deployment_recover_without_reacquisition(self):
        s = self.scenario
        first = s.first_publish()
        s.operations.publish_initial(s.operations.review_publication()["approval_sha256"])
        self.assertEqual(s.delivery.pushes, 1)
        policy = s.operations.standing(1, 2, RELEASE)
        self.assertEqual(policy["publication_interval_hours"], 1)
        self.assertEqual(policy["scheduler_tick_minutes"], 15)
        t = s.transport()
        s.now += timedelta(minutes=45)
        self.assertEqual(s.cycle(policy, t)["status"], "CADENCE_WAIT")
        self.assertEqual(t.requests, [])
        self.assertEqual(s.delivery.pushes, 1)
        s.now += timedelta(minutes=15)
        s.delivery.race = 3
        with self.assertRaisesRegex(PublicationError, "GIT_PUBLICATION_RACE"):
            s.cycle(policy, t)
        self.assertEqual(s.delivery.push_attempts, 4)
        self.assertEqual(
            s.operations.status()["publication"]["verified"]["sha256"], first["sha256"]
        )
        s.reopen()
        with self.assertRaisesRegex(PublicationError, "RECOVERY_REQUIRED"):
            s.cycle(policy, t)
        s.delivery.fail_public = True
        with self.assertRaisesRegex(PublicationError, "PUBLIC_DEPLOYMENT_UNVERIFIED"):
            s.operations.recover_publication(policy["approval_sha256"])
        self.assertEqual(s.delivery.pushes, 2)
        self.assertEqual(
            s.delivery.git("show", "HEAD:data/metars.json"), b"weather from concurrent commit"
        )
        s.delivery.fail_public = False
        result = s.operations.recover_publication(policy["approval_sha256"])
        self.assertEqual(result["sha256"], sha256(s.delivery.deployed()))
        self.assertEqual(s.delivery.pushes, 2)
        self.assertEqual([r.stage for r in t.requests], ["auth", "delta"])
        self.assertEqual(s.cycle(policy, t)["status"], "CADENCE_WAIT")
        self.assertEqual(json.loads(s.delivery.deployed())["publication"]["stale_after_hours"], 2)


if __name__ == "__main__":
    unittest.main()
