"""Offline compatibility and resource limits for private candidate storage."""

import base64
from contextlib import closing
from copy import deepcopy
from datetime import timedelta
import hashlib
import json
import sqlite3
import unittest
from unittest.mock import patch
import zlib

from tests.test_nms_baseline_candidate import feature, initial, NOW
from tests.test_nms_refresh import encode, envelope
from nms_baseline_candidate import (
    REQUIRED_ACTIVATION_GATES,
    build_initial_candidate,
    promote_baseline,
    publication_snapshot,
    reconcile_delta,
)
from nms_candidate_storage import (
    COMPACT_PREFIX,
    LEGACY_PREFIX,
    CandidateError,
    check_compact_size,
    decode_candidate,
    encode_candidate,
)
from nms_engine import accepted_candidate, delta_provenance
from nms_refresh_contract import stamp


def wrapped(payload, prefix=COMPACT_PREFIX):
    return prefix + base64.b64encode(zlib.compress(payload)).decode("ascii")


def delta(candidate, features, now=NOW, **options):
    return reconcile_delta(
        candidate,
        envelope(features),
        requested_since_utc=candidate["watermark"],
        received_utc=stamp(now),
        **options,
    )


def baseline():
    return promote_baseline(
        build_initial_candidate(
            [initial(), initial("UNRESOLVED", "", status="unresolved")],
            capture_started_utc=stamp(NOW - timedelta(minutes=5)),
        ),
        gates=dict.fromkeys(REQUIRED_ACTIVATION_GATES, True),
        accepted_utc=stamp(NOW),
    )


def stored_document(stored):
    return {
        "production_candidate_b64": stored,
        "watermark": decode_candidate(stored)[0]["watermark"],
        "baseline": True,
        "catalog": {},
    }


class CandidateStorageTests(unittest.TestCase):
    def test_legacy_plain_and_compressed_state_reconstruct_canonical_bytes(self):
        candidate = delta(baseline(), [feature("ADDED"), feature("OFF-CATALOG", "ZZZZ")])
        body = encode(candidate)
        for stored in (
            base64.b64encode(body).decode("ascii"),
            wrapped(body, LEGACY_PREFIX),
        ):
            with self.subTest(prefix=stored[:5]):
                state = {**stored_document(stored), "catalog": deepcopy(candidate["catalog"])}
                self.assertEqual(encode(accepted_candidate(state)), body)
                state["catalog"].clear()
                with self.assertRaisesRegex(CandidateError, "^STORE_STATE_INVALID$"):
                    accepted_candidate(state)

    def test_exact_reconstruction_preserves_each_evidence_location_and_literal_fields(self):
        original = feature("ADDED", text="synthetic\r\n" * 1000)
        first = delta(baseline(), [original, feature("OFF-CATALOG", "ZZZZ")])
        changed = deepcopy(original)
        changed["properties"]["coreNOTAMData"]["notam"]["text"] += " variant"
        quarantined = delta(
            first, [changed], NOW + timedelta(hours=1),
            isolate_revision_conflicts=True, response_provenance=lambda _: "1" * 64,
        )
        held = quarantined["revision_quarantine"]["ADDED"]
        quarantined["unresolved_revision_conflicts"] = [{
            "pair_sha256": "2" * 64,
            "prior": deepcopy(held["observations"][0]["record"]),
            "incoming": deepcopy(held["observations"][1]["record"]),
        }]
        # Legitimate literal fallback must survive even when dict comparison
        # considers the version equivalent.
        entry = quarantined["catalog"]["ID-1"]
        entry["current"] = dict(reversed(list(entry["current"].items())))
        quarantined["unresolved_revision_conflicts"][0]["incoming"]["representations"] = None
        body = encode(quarantined)
        stored, metrics = encode_candidate(quarantined)
        repaired = accepted_candidate(stored_document(stored))
        self.assertEqual(encode(repaired), body)
        self.assertEqual(
            publication_snapshot(repaired, generated_utc=stamp(NOW)),
            publication_snapshot(quarantined, generated_utc=stamp(NOW)),
        )
        self.assertLess(metrics["candidate_raw_bytes"], len(body))
        migrated_held = repaired["revision_quarantine"]["ADDED"]["prior_catalog_entry"]
        self.assertIs(migrated_held["current"], migrated_held["versions"][-1])

    def test_compact_budget_and_decoder_limits_are_enforced(self):
        candidate = delta(baseline(), [feature("LARGE", text="a" * 2048)])
        stored, metrics = encode_candidate(candidate)
        limit = metrics["candidate_raw_bytes"]
        self.assertGreater(len(encode(candidate)), limit)
        check_compact_size(candidate, limit)
        with self.assertRaisesRegex(CandidateError, "^OUTPUT_LIMIT$"):
            check_compact_size(candidate, limit - 1)
        with patch("nms_candidate_storage.MAX_DELTA_CANDIDATE_BYTES", limit):
            self.assertEqual(decode_candidate(stored)[1]["candidate_warning"], "CANDIDATE_APPROACHING_LIMIT")
        with patch("nms_candidate_storage.MAX_DELTA_CANDIDATE_BYTES", limit - 1):
            with self.assertRaisesRegex(CandidateError, "^OUTPUT_LIMIT$"):
                encode_candidate(candidate)
            with self.assertRaisesRegex(CandidateError, "^STORE_STATE_INVALID$"):
                decode_candidate(stored)

    def test_invalid_reference_or_container_is_rejected(self):
        candidate = delta(baseline(), [feature("NEW")])
        stored, _ = encode_candidate(candidate)
        candidate_json = zlib.decompress(base64.b64decode(stored.removeprefix(COMPACT_PREFIX)))
        for invalid in (-1, 1, True, None, {"reference": 0}):
            malformed = json.loads(candidate_json)
            malformed["catalog"]["NEW"]["current"] = invalid
            with self.subTest(invalid=invalid):
                with self.assertRaisesRegex(CandidateError, "^STORE_STATE_INVALID$"):
                    decode_candidate(wrapped(encode(malformed)))
        for invalid in ([True], [2], [1, 0], [], [0]):
            malformed = json.loads(candidate_json)
            malformed["catalog"]["NEW"]["versions"][0]["representations"] = invalid
            with self.subTest(invalid=invalid):
                with self.assertRaisesRegex(CandidateError, "^STORE_STATE_INVALID$"):
                    decode_candidate(wrapped(encode(malformed)))
        malformed = json.loads(candidate_json)
        malformed["catalog"]["NEW"]["versions"][0]["original_feature"] = {}
        with self.assertRaisesRegex(CandidateError, "^STORE_STATE_INVALID$"):
            decode_candidate(wrapped(encode(malformed)))
        for payload in (
            b'{"catalog":{},"catalog":{}}', b"[]", b'{"catalog":[],"unresolved_records":[]}'
        ):
            with self.assertRaisesRegex(CandidateError, "^STORE_STATE_INVALID$"):
                decode_candidate(wrapped(payload))
        for compressed in (zlib.compress(candidate_json)[:-1], zlib.compress(candidate_json) + b"x"):
            with self.assertRaisesRegex(CandidateError, "^STORE_STATE_INVALID$"):
                decode_candidate(COMPACT_PREFIX + base64.b64encode(compressed).decode("ascii"))

    def test_follow_on_deltas_preserve_prior_and_match_legacy_reconciliation(self):
        candidate = delta(baseline(), [feature("ADDED")])
        legacy = candidate
        for hour in range(1, 25):
            before = encode(candidate)
            new = [
                feature("ADDED", updated=stamp(NOW + timedelta(hours=hour))),
                feature(f"SYNTHETIC-{hour}", "ZZZZ"),
            ]
            now = NOW + timedelta(hours=hour)
            options = {
                "isolate_revision_conflicts": True,
                "response_provenance": lambda _: "3" * 64,
            }
            legacy = delta(legacy, new, now, **options)
            repaired = delta(candidate, new, now, **options, compact=True)
            self.assertEqual(encode(candidate), before)
            stored, _ = encode_candidate(repaired)
            candidate = accepted_candidate(stored_document(stored))
            self.assertEqual(encode(candidate), encode(legacy))

    def test_retained_provenance_distinguishes_distinct_responses_and_checks_receipts(self):
        observed = feature("QUARANTINED")
        raw = encode(envelope([observed]))
        checksum = hashlib.sha256(raw).hexdigest()
        earlier = stamp(NOW - timedelta(hours=1))
        record = {"received_utc": earlier, "original_feature": observed}
        with closing(sqlite3.connect(":memory:")) as db:
            db.execute("CREATE TABLE responses(attempt, stage, at, body)")
            db.executemany(
                "INSERT INTO responses VALUES (?, 'delta', ?, ?)",
                [("one", earlier, raw), ("two", stamp(NOW), raw)],
            )
            db.execute(
                "INSERT INTO responses VALUES ('two', 'delta-probe-receipt', ?, ?)",
                (stamp(NOW), encode({"capture_completed_utc": earlier, "sha256": checksum})),
            )
            self.assertEqual(delta_provenance(db, raw, stamp(NOW))(record), checksum)
            db.execute("INSERT INTO responses VALUES ('three', 'delta', ?, ?)", (earlier, raw + b" "))
            self.assertIsNone(delta_provenance(db, raw, stamp(NOW))(record))
            db.execute("UPDATE responses SET body=? WHERE attempt='two' AND stage='delta'", (b"{}",))
            with self.assertRaisesRegex(CandidateError, "^CONFLICTING_UPDATE$"):
                delta_provenance(db, raw, stamp(NOW))(record)
            with patch("nms_engine.MAX_RESPONSE_BYTES", len(raw) - 1):
                with self.assertRaisesRegex(CandidateError, "^CONFLICTING_UPDATE$"):
                    delta_provenance(db, raw, stamp(NOW))(record)
