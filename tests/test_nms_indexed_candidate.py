"""Offline migration, exact indexed reconciliation, and protected recovery."""

import base64
from contextlib import closing
from copy import deepcopy
from datetime import timedelta
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from tests.test_nms_candidate_storage import baseline, delta, NOW as BASELINE_NOW
from tests.test_nms_baseline_candidate import feature
from tests.test_nms_operations import RELEASE, SYNTHETIC_LEGACY, Scenario, notice
from tests.test_nms_refresh import NOW, TOKEN, encode, envelope, synthetic_store
from nms_baseline_candidate import CandidateError, publication_snapshot
from nms_candidate_migration import copy_store, migrate
from nms_candidate_storage import encode_candidate
from nms_engine import accepted_candidate
from nms_indexed_candidate import IndexedCandidate, Writer, import_candidate
from nms_ledger_copy import file_digest, snapshot
from nms_operations import Operations, digest
from nms_pages_delivery import sha256
from nms_refresh import Store
from nms_refresh_contract import RefreshError, stamp


def indexed_store(store, candidate=None):
    with store.connect() as db, store.transaction(db):
        state = store.load(db)
        candidate = candidate if candidate is not None else accepted_candidate(state)
        state["production_candidate_b64"] = import_candidate(db, candidate, "synthetic fixture")
        state["baseline"] = True
        state["watermark"] = candidate["watermark"]
        store.save(db, state)


class IndexedCandidateTests(unittest.TestCase):
    def test_logical_corruption_with_healthy_sqlite_pages_stops_publication_or_commit(self):
        prior = delta(baseline(), [notice("SYNTHETIC-A"), notice("SYNTHETIC-B")])
        with tempfile.TemporaryDirectory() as parent:
            store = synthetic_store(parent)
            indexed_store(store, prior)
            with store.connect() as db, store.transaction(db):
                state = store.load(db)
                source = IndexedCandidate(db, state)
                plan = source.delta(
                    envelope([notice("SYNTHETIC-C")]),
                    requested_since_utc=state["watermark"],
                    received_utc=stamp(BASELINE_NOW + timedelta(hours=4)),
                )
                original = source.current("SYNTHETIC-A")["current"]
                for defect, mutation in (
                    ("count", "UPDATE nms_generation SET catalog_count=catalog_count+1"),
                    (
                        "identity",
                        "UPDATE nms_catalog SET current=(SELECT current FROM nms_catalog "
                        "WHERE identity='SYNTHETIC-B') WHERE identity='SYNTHETIC-A'",
                    ),
                    (
                        "reference",
                        "UPDATE nms_record SET body=x'01' WHERE digest=(SELECT current "
                        "FROM nms_catalog WHERE identity='SYNTHETIC-A')",
                    ),
                    ("marker", "UPDATE nms_generation SET marker='stale'"),
                ):
                    with self.subTest(defect=defect):
                        db.execute("SAVEPOINT fault")
                        db.execute(mutation)
                        self.assertEqual(db.execute("PRAGMA integrity_check").fetchall(), [("ok",)])
                        with self.assertRaisesRegex(CandidateError, "STORE_STATE_INVALID"):
                            if defect == "marker":
                                plan.commit(db, state)
                            elif defect == "reference":
                                Writer(source.generation, source.marker, db).record(original)
                            else:
                                Operations._project(IndexedCandidate(db, state).projection(), 2)
                        db.execute("ROLLBACK TO fault")
                        db.execute("RELEASE fault")
                self.assertEqual(encode(IndexedCandidate(db, state).reconstruct()), encode(prior))

    def test_scheduled_cycle_checks_each_phase_and_preserves_accounting_binding(self):
        with (
            tempfile.TemporaryDirectory() as parent,
            patch("nms_operations.LEGACY", SYNTHETIC_LEGACY),
        ):
            s = Scenario(parent)
            s.first_publish()
            indexed_store(s.store)
            statements = []
            check_integrity = Store._check_integrity
            attempt_query = "SELECT id,kind,reserved,last_io,status,error FROM attempts ORDER BY id"

            def trace(statement):
                if statement.startswith("PRAGMA quick_check") or statement == attempt_query:
                    statements.append(statement)

            def trace_integrity(db):
                db.set_trace_callback(trace)
                check_integrity(db)

            def transport(request, _limit):
                body = {"access_token": TOKEN} if request.stage == "auth" else envelope([])
                return 200, {}, encode(body)

            policy = s.operations.standing(1, 2, RELEASE)
            with patch.object(Store, "_check_integrity", side_effect=trace_integrity):
                s.now += timedelta(hours=1)
                result = s.cycle(policy, transport)
            self.assertEqual(result["status"], "PUBLIC_DIGEST_VERIFIED")
            checks = [statement for statement in statements if statement.startswith("PRAGMA")]
            self.assertEqual(checks, ["PRAGMA quick_check"] * 4)
            self.assertEqual(statements.count(attempt_query), 2)

            statements.clear()
            with (
                patch.object(Store, "_check_integrity", side_effect=trace_integrity),
                s.store.review_connect() as db,
            ):
                state = s.store.load(db)
                rows = s.operations._attempts(db)
                _, streamed = s.operations._delta_health(
                    state, s.operations._attempt_rows(db), s.now, db
                )
                self.assertEqual(
                    streamed, digest([rows, state["call_count"], state["response_count"]])
                )
            self.assertIn("PRAGMA quick_check", statements)

    def test_scheduled_cycle_fails_closed_on_corruption_outside_state(self):
        for object_name, corrupt_after_preflight in (
            ("nms_record", False),
            ("sqlite_autoindex_attempts_1", True),
        ):
            with (
                self.subTest(object_name=object_name),
                tempfile.TemporaryDirectory() as parent,
                patch("nms_operations.LEGACY", SYNTHETIC_LEGACY),
            ):
                s = Scenario(parent)
                s.first_publish()
                indexed_store(s.store)
                policy = s.operations.standing(1, 2, RELEASE)
                s.now += timedelta(hours=1)
                previous = s.operations.state()
                published = s.delivery.deployed()
                transport = s.transport()
                path = s.store.root / "account.sqlite3"
                with s.store.review_connect() as db:
                    watermark = s.store.load(db)["watermark"]
                    (page,) = db.execute(
                        "SELECT rootpage FROM sqlite_master WHERE name=?", (object_name,)
                    ).fetchone()
                    (page_size,) = db.execute("PRAGMA page_size").fetchone()
                self.assertGreater(page, 1)
                corrupted_digest = None

                def corrupt_page(*_args, **_kwargs):
                    nonlocal corrupted_digest
                    with path.open("r+b") as stream:
                        stream.seek((page - 1) * page_size)
                        stream.write(b"\x00")  # Invalid SQLite b-tree page type.
                    corrupted_digest = file_digest(path)
                    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
                        self.assertEqual(
                            db.execute("PRAGMA quick_check('state')").fetchall(), [("ok",)]
                        )

                if not corrupt_after_preflight:
                    corrupt_page()
                with (
                    patch.object(s.delivery, "check_current", side_effect=corrupt_page) as check,
                    self.assertRaisesRegex(RefreshError, "HISTORY_OR_STORAGE_UNAVAILABLE"),
                ):
                    s.cycle(policy, transport)
                self.assertEqual(check.call_count, int(corrupt_after_preflight))
                self.assertIsNotNone(corrupted_digest)
                self.assertEqual(file_digest(path), corrupted_digest)
                self.assertEqual(transport.requests, [])
                self.assertEqual(s.delivery.deployed(), published)
                operation = s.operations.state()
                self.assertEqual(operation["verified"], previous["verified"])
                if corrupt_after_preflight:
                    self.assertEqual(operation["pending"]["prior_watermark"], watermark)
                    self.assertNotIn("manifest", operation["pending"])
                else:
                    self.assertEqual(operation, previous)

    def test_migration_preserves_the_catalog_from_a_pre_compact_envelope(self):
        with tempfile.TemporaryDirectory() as parent:
            s = Scenario(parent)
            with s.store.connect() as db, s.store.transaction(db):
                state = s.store.load(db)
                old = accepted_candidate(state)
                state["production_candidate_b64"] = base64.b64encode(encode(old)).decode()
                state["catalog"] = old["catalog"]
                s.store.save(db, state)
            destination = (Path(parent) / "legacy-copy").resolve()
            snapshot(s.store.root, destination)
            store, seal = copy_store(destination)
            self.assertEqual(migrate(store, seal)["legacy_capacity"]["representation"], "json")
            with store.review_connect() as db:
                state = store.load(db)
                self.assertEqual(state["catalog"], {})
                self.assertEqual(encode(IndexedCandidate(db, state).reconstruct()), encode(old))
            self.assertEqual(store.snapshot(), s.store.snapshot())

    def test_online_backup_respects_a_concurrent_writer(self):
        with tempfile.TemporaryDirectory() as parent:
            s = Scenario(parent)
            destination = (Path(parent) / "concurrent-copy").resolve()
            ready = threading.Event()
            finish = threading.Event()
            errors = []

            def writer():
                try:
                    with s.store.connect() as db, s.store.transaction(db):
                        state = s.store.load(db)
                        state["accounting_probe"] = "COMMITTED"
                        s.store.save(db, state)
                        ready.set()
                        if not finish.wait(timeout=10):
                            raise TimeoutError()
                except Exception as error:
                    errors.append(error)

            running = threading.Thread(target=writer)
            running.start()
            try:
                self.assertTrue(ready.wait(timeout=10))
                snapshot(s.store.root, destination)
            finally:
                finish.set()
                running.join(timeout=10)
            self.assertEqual(errors, [])
            copied, _ = copy_store(destination)
            with copied.review_connect() as db:
                self.assertNotIn("accounting_probe", copied.load(db))
            with s.store.review_connect() as db:
                self.assertEqual(s.store.load(db)["accounting_probe"], "COMMITTED")

    def test_equivalence_and_growth_beyond_the_recurring_write_limit(self):
        legacy = baseline()
        with tempfile.TemporaryDirectory() as parent:
            store = synthetic_store(parent)
            indexed_store(store, legacy)
            limit = 20_000
            for cycle in range(1, 26):
                now = stamp(BASELINE_NOW + timedelta(hours=cycle))
                rows = [
                    notice("ASSOCIATED", text=f"SYNTHETIC revision {cycle}", updated=now),
                    feature(
                        "UNRESOLVED-SYNTHETIC",
                        "ZZZZ",
                        text=f"SYNTHETIC private {cycle}",
                        updated=now,
                    ),
                    feature(
                        f"SYNTHETIC-{cycle}", "ZZZZ", text="SYNTHETIC archive " * 250, updated=now
                    ),
                ]
                old_watermark = legacy["watermark"]
                legacy = delta(legacy, rows, BASELINE_NOW + timedelta(hours=cycle), compact=True)
                with store.connect() as db, store.transaction(db):
                    state = store.load(db)
                    source = IndexedCandidate(db, state)
                    with patch("nms_indexed_candidate.MAX_DELTA_CANDIDATE_BYTES", limit):
                        planned = source.delta(
                            envelope(rows),
                            requested_since_utc=old_watermark,
                            received_utc=now,
                        )
                        self.assertLess(planned.capacity["candidate_raw_bytes"], limit)
                        self.assertEqual(
                            Operations._project(planned.projection, 2)[1:],
                            Operations._project(legacy, 2)[1:],
                        )
                        self.assertEqual(
                            publication_snapshot(planned.projection, generated_utc=now),
                            publication_snapshot(legacy, generated_utc=now),
                        )
                        planned.commit(db, state)
                    state.update(
                        production_candidate_b64=planned.marker, watermark=legacy["watermark"]
                    )
                    store.save(db, state)
                    self.assertEqual(
                        encode(IndexedCandidate(db, state).reconstruct()), encode(legacy)
                    )
            self.assertGreater(encode_candidate(legacy)[1]["candidate_raw_bytes"], 3 * limit)
            with store.review_connect() as db:
                state = store.load(db)
                indexed = IndexedCandidate(db, state)
                now = stamp(BASELINE_NOW + timedelta(hours=26))
                with patch("nms_indexed_candidate.MAX_DELTA_CANDIDATE_BYTES", 100):
                    # Lower the test limit after loading the unchanged prior.
                    with self.assertRaisesRegex(CandidateError, "OUTPUT_LIMIT"):
                        indexed.delta(
                            envelope([notice("TOO-BIG")]),
                            requested_since_utc=state["watermark"],
                            received_utc=now,
                        )

    def test_indexed_disk_preflight_boundary(self):
        with tempfile.TemporaryDirectory() as parent:
            s = Scenario(parent)
            indexed_store(s.store)
            state, _ = s.operations._ledger()
            required = s.operations._storage_capacity(state)["storage_required_bytes"]
            with patch(
                "nms_operations.shutil.disk_usage", return_value=SimpleNamespace(free=required)
            ):
                self.assertTrue(s.operations.status()["capacity"]["storage_ready"])
            with patch(
                "nms_operations.shutil.disk_usage", return_value=SimpleNamespace(free=required - 1)
            ):
                self.assertFalse(s.operations.status()["capacity"]["storage_ready"])
                transport = s.transport(notice("UNREACHED"))
                with self.assertRaisesRegex(RefreshError, "PRIVATE_STORAGE_CAPACITY_UNAVAILABLE"):
                    s.collect(transport)
                self.assertEqual(transport.requests, [])
                self.assertEqual(s.operations.status()["accounted_attempts"], 0)

    def test_interrupted_indexed_acceptance_rolls_back_all_rows(self):
        with tempfile.TemporaryDirectory() as parent:
            s = Scenario(parent)
            indexed_store(s.store)
            with s.store.connect() as db:
                state = s.store.load(db)
                source = IndexedCandidate(db, state)
                before = encode(source.reconstruct())
                counts = db.execute("SELECT count(*) FROM nms_record").fetchone()
                planned = source.delta(
                    envelope([notice("SYNTHETIC-NEW")]),
                    requested_since_utc=state["watermark"],
                    received_utc=stamp(s.now),
                )
                with self.assertRaisesRegex(RefreshError, "RECOVERY_REQUIRED"):
                    with s.store.transaction(db):
                        planned.commit(db, state)
                        raise RefreshError("RECOVERY_REQUIRED")
                self.assertEqual(db.execute("SELECT count(*) FROM nms_record").fetchone(), counts)
                self.assertEqual(
                    encode(IndexedCandidate(db, s.store.load(db)).reconstruct()), before
                )
                with s.store.transaction(db):
                    planned.commit(db, state)
                    state.update(
                        production_candidate_b64=planned.marker,
                        watermark=planned.result["watermark"],
                    )
                    s.store.save(db, state)
                with self.assertRaisesRegex(CandidateError, "STORE_STATE_INVALID"):
                    with s.store.transaction(db):
                        planned.commit(db, s.store.load(db))

    def test_quarantine_uses_indexed_fingerprints_and_preserves_all_versions(self):
        original = notice("HELD")
        prior = delta(baseline(), [original, notice("OTHER")])
        initial_alternate = deepcopy(original)
        initial_alternate["properties"]["coreNOTAMData"]["notam"]["text"] = "SYNTHETIC alternate"
        episodes = (
            [initial_alternate],
            [original, initial_alternate],
            [notice("HELD", text="SYNTHETIC third")],
        )
        options = {"isolate_revision_conflicts": True, "response_provenance": lambda _: "1" * 64}
        with tempfile.TemporaryDirectory() as parent:
            store = synthetic_store(parent)
            indexed_store(store, prior)
            for cycle, features in enumerate(episodes, 1):
                now = BASELINE_NOW + timedelta(hours=cycle)
                legacy = delta(prior, features, now, **options, compact=True)
                with store.connect() as db, store.transaction(db):
                    state = store.load(db)
                    planned = IndexedCandidate(db, state).delta(
                        envelope(features),
                        requested_since_utc=prior["watermark"],
                        received_utc=stamp(now),
                        **options,
                    )
                    self.assertEqual(
                        Operations._project(planned.projection, 2)[1:],
                        Operations._project(legacy, 2)[1:],
                    )
                    planned.commit(db, state)
                    state.update(
                        production_candidate_b64=planned.marker, watermark=legacy["watermark"]
                    )
                    store.save(db, state)
                    self.assertEqual(
                        encode(IndexedCandidate(db, state).reconstruct()), encode(legacy)
                    )
                prior = legacy

            with store.connect() as db, store.transaction(db):
                state = store.load(db)
                for defect, mutation in (
                    (
                        "missing warning",
                        "UPDATE nms_quarantine SET details=json_set(details,'$.airport_associations',json('[]'))",
                    ),
                    (
                        "missing variant",
                        "DELETE FROM nms_history WHERE position IN (SELECT position FROM nms_history WHERE kind='observation' ORDER BY position LIMIT 2)",
                    ),
                    ("missing archived record", "DELETE FROM nms_catalog WHERE identity='HELD'"),
                ):
                    with self.subTest(defect=defect):
                        db.execute("SAVEPOINT fault")
                        db.execute(mutation)
                        self.assertEqual(db.execute("PRAGMA integrity_check").fetchall(), [("ok",)])
                        with self.assertRaisesRegex(CandidateError, "STORE_STATE_INVALID"):
                            IndexedCandidate(db, state).projection()
                        db.execute("ROLLBACK TO fault")
                        db.execute("RELEASE fault")

    def test_sealed_backup_migration_and_interrupted_transaction(self):
        with tempfile.TemporaryDirectory() as parent:
            scenario = Scenario(parent)
            source = scenario.store
            source_path = source.root / "account.sqlite3"
            original = file_digest(source_path)
            destination = (Path(parent) / "sealed").resolve()
            snapshot(source.root, destination)
            self.assertEqual(file_digest(source_path), original)
            copied, seal = copy_store(destination)
            # Force process death with a flushed SQLite rollback journal.
            script = """
from pathlib import Path
import os
import sys
from nms_candidate_migration import copy_store, migrate

def terminate(db):
    db.execute("PRAGMA cache_size=1")
    for i in range(60):
        db.execute("UPDATE state SET document=document || ?", (" " * 4096,))
    os._exit(39)

store, seal = copy_store(Path(sys.argv[1]))
migrate(store, seal, before_commit=terminate)
"""
            script_path = Path(__file__).resolve().parents[1] / "scripts" / "notam"
            child = subprocess.run(
                [sys.executable, "-B", "-c", script, str(destination)],
                env={**os.environ, "PYTHONPATH": str(script_path)},
                capture_output=True,
            )
            self.assertEqual(child.returncode, 39, child.stderr)
            with self.assertRaisesRegex(RefreshError, "RECOVERY_REQUIRED"):
                with copied.connect():
                    self.fail("A hot journal must block ordinary writers")
            result = Operations(copied, clock=lambda: NOW).recover_journal()
            self.assertEqual(result["status"], "READ_ONLY")
            self.assertEqual(
                len(list((destination / "production-operations").glob("rollback-*"))), 1
            )
            self.assertEqual(file_digest(destination / "account.sqlite3"), seal["database_sha256"])
            result = migrate(copied, seal)
            self.assertEqual(result["status"], "MIGRATED_OFFLINE_COPY")
            self.assertEqual(migrate(copied, seal), {"status": "ALREADY_MIGRATED"})
            self.assertEqual(copied.snapshot(), source.snapshot())

    def test_accounted_recurring_transport_and_retained_recovery_use_the_index(self):
        with (
            tempfile.TemporaryDirectory() as parent,
            patch("nms_operations.LEGACY", SYNTHETIC_LEGACY),
        ):
            s = Scenario(parent)
            indexed_store(s.store)
            s.first_publish()
            s.now += timedelta(hours=1)
            policy = s.operations.standing(1, 2, RELEASE, isolate_revision_conflicts=True)
            row = feature("RETAINED", "ZZZZ")
            row["synthetic_padding"] = "SYNTHETIC " * 2000
            transport = s.transport(row)
            with patch("nms_indexed_candidate.MAX_DELTA_CANDIDATE_BYTES", 10_000):
                with self.assertRaisesRegex(RefreshError, "CANDIDATE_SIZE_LIMIT"):
                    s.cycle(policy, transport)
            before = s.operations.status()
            with s.store.review_connect() as db:
                (attempt, body) = db.execute(
                    "SELECT attempt,body FROM responses WHERE stage='delta' ORDER BY at DESC LIMIT 1"
                ).fetchone()
            args = (attempt, sha256(body), before["watermark"])
            review = s.operations.review_retained_delta(*args, isolate=True)
            recovered = s.operations.recover_retained_delta(
                *args,
                None,
                review["approval_sha256"],
                isolate=True,
            )
            self.assertEqual(recovered["status"], "ACCEPTED_PRIVATE_NOT_PUBLISHED")
            self.assertEqual(
                s.operations.review_retained_delta(*args, isolate=True)["status"],
                "ALREADY_RECOVERED",
            )
            after = s.operations.status()
            for key in ("accounted_attempts", "accounted_calls", "retained_responses"):
                self.assertEqual(after[key], before[key])
            delivered = s.operations.recover_publication(review["publication_approval_sha256"])
            self.assertEqual(delivered["sha256"], review["manifest"]["sha256"])
            self.assertEqual(len(transport.requests), 2)
