"""Synthetic end-to-end tests for the offline ATIS engine."""

import datetime as dt
import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from random import Random
from unittest.mock import patch

from scripts.atis_stream.collector import Collector, ResponseError, SILENCE
from scripts.atis_stream.reports import (
    FUTURE_TOLERANCE,
    MINUTE,
    RETENTION,
    SECOND,
    cursor_ticks,
    timestamp_ticks,
)
from scripts.atis_stream.simulated import Clock, Provider, Publication, encode_event
from scripts.atis_stream.sse import Decoder, Event
from scripts.atis_stream.store import DEFAULT_OVERLAP, CheckpointIntegrityError, Store

EPOCH = dt.datetime(2026, 12, 7, tzinfo=dt.timezone.utc)
NOW = timestamp_ticks("2026-12-07T00:00:00Z")
AIRPORTS = ("KMEM", "KORD")


def report(delta=0, *, airport="KMEM", kind="arr", text="synthetic alpha"):
    seconds, fraction = divmod(delta, SECOND)
    stamp = EPOCH + dt.timedelta(seconds=seconds)
    return {
        "airport": airport,
        "type": kind,
        "datis": text,
        "code": "A",
        "time": "0000",
        "updatedAt": stamp.strftime("%Y-%m-%dT%H:%M:%S") + f".{fraction:07d}Z",
    }


def event(item):
    return Event(str(timestamp_ticks(item["updatedAt"])), json.dumps(item).encode())


class FramingTests(unittest.TestCase):
    def test_utf8_bom_mixed_endings_and_multiline_data_across_every_byte(self):
        stream = (
            ": keepalive\r\n\r\nid: 639262087206829232\r"
            'event: report\ndata: {"text":\r\ndata: "é"}\r\r'
            "id: 639262087206829233\ndata: uncommitted\n"
        ).encode("utf-8-sig")
        decoder = Decoder()
        actual = [item for byte in stream for item in decoder.feed(bytes([byte]))]
        self.assertEqual(actual, [Event("639262087206829232", '{"text":\n"é"}'.encode())])

    def test_id_is_explicit_and_conflicting_or_null_ids_are_ambiguous(self):
        decoder = Decoder()
        events = list(
            decoder.feed(
                b"id: 12\ndata: x\n\ndata: y\n\n"
                b"id: 12\nid: 13\ndata: a\n\nid: 13\x00\ndata: b\n\n"
                b"id: 14\n\ndata: c\n\nid: 15\ndata\n\n"
            )
        )
        self.assertEqual([item.event_id for item in events], ["12", None, None, None, None, "15"])
        self.assertEqual(events[-1].data, b"")

    def test_oversized_complete_event_bounds_memory_and_recovers_next_frame(self):
        decoder = Decoder(max_bytes=64)
        self.assertEqual(list(decoder.feed(b"data: " + b"x" * 10000)), [])
        events = list(decoder.feed(b"\nid: 123\n\nid: 125\ndata: ok\n\n"))
        self.assertEqual(len(events[0].data), 58)
        self.assertTrue(events[0].oversized)
        self.assertEqual(events[1], Event("125", b"ok"))

    def test_exact_tick_boundary_offset_and_id_validation(self):
        stamp = "2026-12-07T00:00:00.0000001Z"
        self.assertEqual(timestamp_ticks(stamp), NOW + 1)
        self.assertEqual(timestamp_ticks("2026-12-06T18:00:00.0000002-06:00"), NOW + 2)
        self.assertEqual(cursor_ticks(str(NOW + 1)), NOW + 1)
        self.assertEqual(float(NOW + 1), float(NOW + 2))
        self.assertEqual(timestamp_ticks("9999-12-31T23:59:59.9999999Z"), 3155378975999999999)
        for value in ("01", "1e2", "-1", " 1", NOW, str(2**63)):
            with self.subTest(value=value), self.assertRaises(ValueError):
                cursor_ticks(value)
        for value in (
            "2026-12-07T00:00:00",
            stamp.replace("0000001", "00000001"),
            "2026-12-07T00:00:00+01:60",
        ):
            with self.subTest(value=value), self.assertRaises(ValueError):
                timestamp_ticks(value)


class EngineTests(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory(prefix="ATIS synthetic "))
        self.path = Path(folder, "cache #ü.sqlite")
        self.clock = Clock(NOW)

    def new_store(self, **kwargs):
        return Store(self.path, AIRPORTS, create=True, **kwargs)

    def bootstrap(self, store, *, snapshot=None, provider=None):
        if provider is None:
            provider = Provider(self.clock)
            provider.snapshots.append([report(-MINUTE)] if snapshot is None else snapshot)
        collector = Collector(store, provider, self.clock, rng=Random(1))
        self.assertEqual(collector.bootstrap(), "ready")
        return collector, provider

    def test_latest_per_airport_type_with_equal_tick_conflict_and_staleness(self):
        with self.new_store(quarantine_limit=1) as store:
            self.bootstrap(store, snapshot=[report(-MINUTE), report(-MINUTE, kind="dep")])
            first = report(1)
            newest = report(2, text="synthetic newer")
            other = report(2, airport="KORD")
            combined = report(2, kind="combined")
            same_time = dict(first, updatedAt="2026-12-06T18:00:00.0000001-06:00")
            self.assertEqual(store.apply_event(event(first), NOW), "stored")
            self.assertEqual(store.apply_event(event(same_time), NOW), "duplicate")
            self.assertEqual(store.apply_event(event(newest), NOW + 2), "stored")
            self.assertEqual(store.apply_event(event(other), NOW + 2), "stored")
            self.assertEqual(store.apply_event(event(combined), NOW + 2), "stored")
            self.assertEqual(store.apply_event(event(first), NOW), "stale-replay")
            conflict = report(2, text="synthetic conflicting")
            self.assertEqual(store.apply_event(event(conflict), NOW), "conflict")
            self.assertEqual(store.apply_event(event(conflict), NOW), "conflict")
            self.assertEqual(store.db.execute("SELECT COUNT(*) FROM quarantine").fetchone(), (1,))
            store.apply_event(Event(str(NOW + 3), b"bad"), NOW)
            current = store.latest(NOW + 45 * MINUTE + 2)
            self.assertEqual(
                current["KMEM", "arr"],
                {"report": newest, "received_ticks": NOW + 2, "stale": False, "conflicted": True},
            )
            self.assertTrue(current["KMEM", "dep"]["stale"])
            self.assertEqual(current["KORD", "arr"]["report"], other)
            self.assertEqual(current["KMEM", "combined"]["report"], combined)
            self.assertEqual(store.apply_event(event(report(4)), NOW), "stored")
            self.assertFalse(store.latest(NOW)["KMEM", "arr"]["conflicted"])

    def test_source_and_receipt_freshness_are_independent_and_replay_keeps_receipt(self):
        source = report(4 * MINUTE)
        with self.new_store() as store:
            self.bootstrap(store, snapshot=[source, report(-4 * MINUTE, kind="dep")])
            replay = NOW + 44 * MINUTE
            self.assertEqual(store.apply_event(event(source), replay), "duplicate")
            self.assertFalse(store.latest(replay)["KMEM", "arr"]["stale"])
            self.assertTrue(store.latest(replay)["KMEM", "dep"]["stale"])
            last = store.latest(NOW + 45 * MINUTE + 1)["KMEM", "arr"]
            self.assertEqual(last["received_ticks"], NOW)
            self.assertTrue(last["stale"])
            self.assertTrue(store.latest(NOW - 2 * MINUTE)["KMEM", "arr"]["stale"])

    def test_bad_and_excluded_events_advance_only_trustworthy_high_water_without_retry(self):
        with self.new_store(quarantine_limit=2) as store:
            collector, provider = self.bootstrap(store)
            valid = report(1)
            final = report(8, kind="dep")
            provider.streams.append(
                [
                    (0, b"id: " + str(NOW + 5).encode() + b"\ndata: {broken\n\n"),
                    (0, encode_event(valid)),
                    (0, encode_event(report(6, airport="ZZZZ"))),
                    (0, b"id: " + str(NOW + 7).encode() + b"\ndata: " + b"x" * 80000 + b"\n\n"),
                    (0, encode_event(final)),
                ]
            )
            self.assertEqual(collector.stream_once(), "transport")  # EOF after the valid event
            self.assertEqual(provider.open_streams, 0)
            self.assertEqual([call[0] for call in provider.calls], ["all", "stream"])
            self.assertEqual(store.latest(NOW)["KMEM", "dep"]["report"], final)
            self.assertEqual(store.checkpoint().high_id, str(NOW + 8))
            self.assertEqual(
                store.db.execute(
                    "SELECT event_id, reason, length(sample) FROM quarantine ORDER BY sequence"
                ).fetchall(),
                [
                    (str(NOW + 6), "outside-filter", len(event(report(6, airport="ZZZZ")).data)),
                    (str(NOW + 7), "oversized-payload", 512),
                ],
            )

    def test_rejected_complete_high_water_persists_and_partial_frame_does_not(self):
        with self.new_store() as store:
            collector, provider = self.bootstrap(store)
            provider.streams.append(
                [
                    (0, f"id: {NOW + 1}\ndata: {{broken\n\n".encode()),
                    (0, encode_event(report(2))[:-2]),
                ]
            )
            self.assertEqual(collector.stream_once(), "transport")
        with Store(self.path, AIRPORTS) as store:
            point = store.checkpoint()
            self.assertEqual((point.high_id, point.disposition), (str(NOW + 1), "rejected"))
            self.assertEqual(store.resume(NOW).cursor, str(NOW - DEFAULT_OVERLAP))
            self.assertEqual(store.latest(NOW)["KMEM", "arr"]["report"], report(-MINUTE))

    def test_ambiguous_frame_halts_without_processing_following_frame(self):
        with self.new_store() as store:
            collector, provider = self.bootstrap(store)
            provider.streams.append([(0, b"data: missing id\n\n" + encode_event(report(2)))])
            self.assertEqual(collector.run(until=NOW + MINUTE), "halted")
            self.assertEqual(store.checkpoint().uncertainty, "ambiguous-event-id")
            self.assertIsNone(store.checkpoint().high_id)
            self.assertEqual(provider.open_streams, 0)
        with Store(self.path, AIRPORTS) as store:
            collector = Collector(store, provider, self.clock)
            self.assertEqual(collector.bootstrap(), "halted")
            self.assertEqual(collector.stream_once(), "halted")
            self.assertEqual(len(provider.calls), 2)

    def test_id_source_disagreement_halts_even_when_type_is_wrong(self):
        with self.new_store() as store:
            self.bootstrap(store)
            bad = Event(str(NOW + 2), event(report(1, kind="bogus")).data)
            self.assertEqual(store.apply_event(bad, NOW), "halted")
            self.assertEqual(store.checkpoint().uncertainty, "event-id-timestamp-disagreement")
            self.assertEqual(store.db.execute("SELECT COUNT(*) FROM quarantine").fetchone(), (0,))

    def test_checkpoint_tampering_halts_on_open_and_does_not_reset(self):
        with self.new_store() as store:
            self.bootstrap(store)
            store.apply_event(event(report(1)), NOW)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("UPDATE checkpoint SET high_id = ?, high_ticks = ?", (str(NOW + 2), NOW + 2))
        with self.assertRaises(CheckpointIntegrityError):
            with Store(self.path, AIRPORTS):
                self.fail("Must fail closed before ownership is usable")
        with self.assertRaises(FileExistsError):
            with self.new_store():
                self.fail("Must preserve the existing ledger")

    def test_missing_database_is_never_silently_recreated(self):
        with self.assertRaises(FileNotFoundError):
            with Store(self.path, AIRPORTS):
                self.fail("Opening a missing database must fail")
        self.assertFalse(self.path.exists())

    def test_storage_failure_rolls_back_event_and_halts_without_retry(self):
        with self.new_store() as store:
            collector, provider = self.bootstrap(store)
            store.db.execute(f"""
                CREATE TRIGGER fail_checkpoint BEFORE INSERT ON checkpoint
                WHEN NEW.high_ticks = {NOW + 1}
                BEGIN SELECT RAISE(ABORT, 'synthetic disk write failure'); END
            """)
            provider.streams.append([(0, encode_event(report(1)))])
            self.assertEqual(collector.run(until=NOW + MINUTE), "halted")
            self.assertEqual(provider.open_streams, 0)
            self.assertEqual(store.latest(NOW)["KMEM", "arr"]["report"], report(-MINUTE))
            self.assertIsNone(store.checkpoint().high_id)
            self.assertEqual(store.checkpoint().state, "halted")
            self.assertEqual(collector.ledger.counts(), {"initial": 1, "all": 1})

    def test_checkpoint_and_filter_recovery_are_explicit_and_fingerprint_is_stable(self):
        with self.new_store(overlap=2 * MINUTE) as store:
            self.bootstrap(store)
            self.assertEqual(store.resume(NOW).cursor, str(NOW - 2 * MINUTE))
            self.assertEqual(store.resume(NOW + RETENTION - 2 * MINUTE - 1).state, "ready")
            self.assertEqual(store.resume(NOW + RETENTION - 2 * MINUTE).state, "baseline")
        with Store(self.path, reversed(AIRPORTS)) as store:
            self.assertEqual(store.resume(NOW).uncertainty, "replay-retention-expired")
        with Store(self.path, ("KORD",)) as store:
            self.assertEqual(store.resume(NOW).uncertainty, "filter-or-catalog-changed")
            self.assertEqual(store.latest(NOW), {})
            self.bootstrap(store, snapshot=[report(airport="KORD")])
            self.assertEqual(set(store.latest(NOW)), {("KORD", "arr")})
        with (
            patch(
                "scripts.atis_stream.store.airport_catalog",
                return_value={"ORD": "KORD", "MEM": "KMEM"},
            ),
            Store(self.path, ("KORD",)) as store,
        ):
            self.assertEqual(store.resume(NOW).uncertainty, "filter-or-catalog-changed")

    def test_bootstrap_race_replay_then_outage_snapshot_converges_to_mock_oracle(self):
        seed = report(-2 * MINUTE)
        race = report(-MINUTE, kind="dep", text="synthetic event after snapshot freeze")
        newer = report(3 * SECOND, text="synthetic reconnect")
        late_older = report(2 * SECOND, text="synthetic old replay")
        after = report(RETENTION + MINUTE, text="synthetic post-outage")
        final = report(RETENTION + MINUTE + 1, airport="KORD")
        trace = [
            Publication(NOW - 2 * MINUTE, seed),
            Publication(NOW + SECOND, race),
            Publication(NOW + 3 * SECOND, newer),
            Publication(NOW + 4 * SECOND, late_older),
            Publication(NOW + RETENTION + MINUTE, after),
            Publication(NOW + RETENTION + MINUTE + 1, final),
        ]
        provider = Provider(self.clock, trace=trace, snapshot_delay=2 * SECOND)
        with self.new_store() as store:
            collector, _ = self.bootstrap(store, provider=provider)
            self.assertEqual(store.checkpoint().candidate, NOW)
            self.assertEqual(collector.stream_once(), "transport")
            self.assertEqual(provider.calls[-1][2], str(NOW - DEFAULT_OVERLAP))
            self.assertEqual(store.latest(NOW)["KMEM", "dep"]["report"], race)
            self.clock.advance(collector.ledger.not_before() - self.clock.now)
            self.assertEqual(collector.stream_once(), "transport")
            self.assertEqual(store.latest(self.clock.now)["KMEM", "arr"]["report"], newer)
            high = store.checkpoint().high_id
        self.clock.advance(RETENTION + 2 * MINUTE)
        with Store(self.path, AIRPORTS) as store:
            collector = Collector(store, provider, self.clock)
            prior_calls = len(provider.calls)
            self.assertEqual(collector.run(until=self.clock.now + MINUTE), "baseline")
            self.assertEqual(len(provider.calls), prior_calls)
            self.assertEqual(store.resume(self.clock.now).uncertainty, "replay-retention-expired")
            self.assertEqual(collector.bootstrap(), "ready")
            self.assertEqual(store.checkpoint().high_id, high)
            expected = {("KMEM", "arr"): after, ("KMEM", "dep"): race, ("KORD", "arr"): final}
            oracle = {(item["airport"], item["type"]): item for item in provider.latest_published()}
            self.assertEqual(oracle, expected)
            observed = {key: value["report"] for key, value in store.latest(self.clock.now).items()}
            self.assertEqual(observed, oracle)
            self.assertTrue(store.latest(self.clock.now)["KMEM", "dep"]["stale"])
            self.assertIn("continuity-uncertain", store.checkpoint().uncertainty)
            self.assertEqual(collector.ledger.counts(), {"all": 2, "initial": 1, "reconnect": 1})

    def test_snapshot_comparator_retains_last_good_conflict_and_keeps_omitted_types(self):
        original = report()
        dep = report(kind="dep")
        conflicting = report(text="synthetic conflicting baseline")
        with self.new_store() as store:
            collector, provider = self.bootstrap(store, snapshot=[original, dep])
            provider.snapshots.append([conflicting, report(-1)])
            self.assertEqual(collector.bootstrap(reconcile=True), "ready")
            retained = store.latest(self.clock.now)
            self.assertEqual(retained["KMEM", "arr"]["report"], original)
            self.assertTrue(retained["KMEM", "arr"]["conflicted"])
            self.assertEqual(retained["KMEM", "dep"]["report"], dep)
            self.assertEqual(
                store.db.execute("SELECT origin, reason FROM quarantine").fetchone(),
                ("snapshot", "equal-time-conflict"),
            )

    def test_failed_bootstrap_and_provider_invalid_cursor_require_explicit_recovery(self):
        provider = Provider(self.clock)
        provider.snapshots.extend(([report(6 * MINUTE)], [report()]))
        with self.new_store() as store:
            collector = Collector(store, provider, self.clock, rng=Random(4))
            self.assertEqual(collector.bootstrap(), "invalid-snapshot")
            self.assertEqual(store.resume(NOW).uncertainty, "failed-initialization")
            self.assertEqual(collector.run(until=NOW + MINUTE), "baseline")
            self.assertEqual(len(provider.calls), 1)
            self.assertEqual(collector.bootstrap(), "ready")
            provider.streams.append(ResponseError(400, invalid_cursor=True))
            self.assertEqual(collector.run(until=NOW + MINUTE), "baseline")
            self.assertEqual(store.checkpoint().uncertainty, "provider-rejected-cursor")
            self.assertEqual([call[0] for call in provider.calls], ["all", "all", "stream"])

    def test_keepalives_prevent_silence_but_do_not_make_source_fresh(self):
        with self.new_store() as store:
            collector, provider = self.bootstrap(store, snapshot=[report(-46 * MINUTE)])
            provider.streams.append(
                [
                    (44 * SECOND, b": keepalive\n\n"),
                    (44 * SECOND, b": keepalive\n\n"),
                    (SILENCE, encode_event(report())),
                ]
            )
            self.assertEqual(collector.stream_once(), "silence")
            self.assertEqual(self.clock.now - NOW, 133 * SECOND)
            self.assertTrue(store.latest(self.clock.now)["KMEM", "arr"]["stale"])
            self.assertIsNone(store.checkpoint().high_id)

    def test_retry_after_attempt_limits_and_trial_stop_persist_across_reopen(self):
        with self.new_store() as store:
            collector, provider = self.bootstrap(store)
            provider.streams.append(ResponseError(503, retry_after="180"))
            self.assertEqual(collector.stream_once(), "transport")
            self.assertEqual(collector.ledger.not_before(), NOW + 180 * SECOND)
        with Store(self.path, AIRPORTS) as store:
            collector = Collector(store, provider, self.clock, rng=Random(2))
            self.assertEqual(collector.stream_once(), "backoff")
            self.clock.advance(180 * SECOND)
            provider.streams.append(ResponseError(429, retry_after="Mon, 07 Dec 2026 01:00:00 GMT"))
            self.assertEqual(collector.run(until=self.clock.now + MINUTE), "rate-limited")
            self.assertEqual(collector.ledger.not_before(), NOW + 60 * MINUTE)
        with Store(self.path, AIRPORTS) as store:
            collector = Collector(store, provider, self.clock)
            self.assertEqual(collector.stream_once(), "trial-stopped")
            self.assertEqual(collector.check_stations(), "trial-stopped")
            self.assertEqual(collector.ledger.counts(), {"all": 1, "initial": 1, "reconnect": 1})

    def test_retry_uses_bounded_jitter_and_cannot_transfer_category_budget(self):
        with self.new_store() as store:
            collector, provider = self.bootstrap(store)
            provider.station_responses.extend((["ZZZZ", "KMEM"], ["KORD"]))
            self.assertEqual(collector.check_stations(), {"KMEM"})
            self.assertEqual(collector.check_stations(), {"KORD"})
            self.assertEqual(collector.check_stations(), "request-limit")
            self.assertEqual(collector.run(until=NOW + 30 * MINUTE), "request-limit")
            calls = [call[1] for call in provider.calls if call[0] == "stream"]
            self.assertEqual(len(calls), 6)
            for index, (a, b) in enumerate(zip(calls, calls[1:])):
                floor = 5 * SECOND * 2**index
                self.assertGreaterEqual(b - a, floor)
                self.assertLessEqual(b - a, floor * 5 // 4)
            self.assertEqual(
                collector.ledger.counts(), {"all": 1, "initial": 1, "reconnect": 5, "stations": 2}
            )

    def test_denied_optional_bulk_refresh_does_not_invalidate_checkpoint(self):
        provider = Provider(self.clock)
        provider.snapshots.extend([[report(-MINUTE)] for _ in range(5)])
        with self.new_store() as store:
            collector, _ = self.bootstrap(store, provider=provider)
            for _ in range(4):
                self.assertEqual(collector.bootstrap(reconcile=True), "ready")
            before = store.checkpoint()
            self.assertEqual(collector.bootstrap(reconcile=True), "request-limit")
            self.assertEqual(store.checkpoint(), before)
            self.assertEqual(len(provider.calls), 5)
        with Store(self.path, AIRPORTS) as store:
            collector = Collector(store, provider, self.clock)
            provider.streams.append([(0, encode_event(report(1)))])
            self.assertEqual(collector.stream_once(), "transport")
            before = store.checkpoint()
            self.assertEqual(collector.bootstrap(reconcile=True), "backoff")
            self.assertEqual(store.checkpoint(), before)
            self.assertEqual(len(provider.calls), 6)
            self.assertEqual(collector.ledger.counts(), {"all": 5, "initial": 1})

    def test_minimum_overlap_recovers_distinct_airport_at_same_tick_after_restart(self):
        with self.assertRaisesRegex(ValueError, "positive"):
            self.new_store(overlap=0)
        first, second = report(1), report(1, airport="KORD")
        trace = [Publication(NOW + 1, first), Publication(NOW + SECOND, second)]
        provider = Provider(self.clock, trace=trace)
        provider.snapshots.append([report(-MINUTE)])
        with self.new_store(overlap=1) as store:
            collector, _ = self.bootstrap(store, provider=provider)
            self.clock.advance(1)
            self.assertEqual(collector.stream_once(), "transport")
            self.assertEqual(store.checkpoint().high_ticks, NOW + 1)
            self.assertNotIn(("KORD", "arr"), store.latest(self.clock.now))
            received = store.latest(self.clock.now)["KMEM", "arr"]["received_ticks"]
            self.clock.advance(collector.ledger.not_before() - self.clock.now)
        with Store(self.path, AIRPORTS, overlap=1) as store:
            collector = Collector(store, provider, self.clock)
            self.assertEqual(collector.stream_once(), "transport")
            self.assertEqual(provider.calls[-1][2], str(NOW - 1))
            latest = store.latest(self.clock.now)
            self.assertEqual(latest["KORD", "arr"]["report"], second)
            self.assertEqual(latest["KMEM", "arr"]["received_ticks"], received)

    def test_short_overlap_recovers_on_time_airport_after_maximum_forward_skew(self):
        elapsed = 2 * MINUTE
        received = NOW + elapsed
        skewed = report(elapsed + FUTURE_TOLERANCE)
        on_time = report(elapsed, airport="KORD")
        provider = Provider(
            self.clock,
            trace=[Publication(received, skewed), Publication(received + 1, on_time)],
        )
        provider.snapshots.append([report(-MINUTE)])
        with self.new_store(overlap=1) as store:
            collector, _ = self.bootstrap(store, provider=provider)
            self.clock.advance(elapsed)
            self.assertEqual(collector.stream_once(), "transport")
            self.assertNotIn(("KORD", "arr"), store.latest(received))
            point = store.checkpoint()
            self.assertEqual(point.high_id, str(received + FUTURE_TOLERANCE))
            self.assertEqual(point.high_ticks, received + FUTURE_TOLERANCE)
            self.assertEqual(point.disposition, "stored")
        # Restart after the provider's fast clock has already been overtaken.
        self.clock.advance(FUTURE_TOLERANCE + SECOND)
        with Store(self.path, AIRPORTS, overlap=1) as store:
            collector = Collector(store, provider, self.clock)
            self.assertEqual(collector.stream_once(), "transport")
            self.assertEqual(provider.calls[-1][2], str(received - 2))
            latest = store.latest(self.clock.now)
            self.assertEqual(latest["KORD", "arr"]["report"], on_time)
            self.assertEqual(latest["KMEM", "arr"]["received_ticks"], received)
            self.assertEqual(store.checkpoint(), point)
            self.assertEqual(collector.ledger.counts(), {"all": 1, "initial": 1, "reconnect": 1})
            # Retention applies to the cursor we actually send, not the raw event ID.
            self.assertEqual(store.resume(received - 2 + RETENTION - 1).state, "ready")
            self.assertEqual(store.resume(received - 2 + RETENTION).state, "baseline")

    def test_default_overlap_recovers_late_airports_at_and_inside_receipt_window(self):
        elapsed = 30 * MINUTE
        received = NOW + elapsed
        edge = elapsed - DEFAULT_OVERLAP
        fast = report(elapsed + FUTURE_TOLERANCE)
        late = report(elapsed - FUTURE_TOLERANCE, airport="KORD")
        at_edge = report(edge, airport="KORD", kind="dep")
        same_tick = report(edge, kind="dep")
        outside = report(edge - 1, kind="combined")
        provider = Provider(
            self.clock,
            trace=[
                Publication(received, fast),
                *(Publication(received + 1, item) for item in (late, at_edge, same_tick, outside)),
            ],
        )
        provider.snapshots.append([report(-MINUTE)])
        with self.new_store() as store:
            collector, _ = self.bootstrap(store, provider=provider)
            self.clock.advance(elapsed)
            self.assertEqual(collector.stream_once(), "transport")
            self.assertEqual(set(store.latest(received)), {("KMEM", "arr")})
            point = store.checkpoint()
            self.assertEqual(point.high_ticks, received + FUTURE_TOLERANCE)
            self.assertEqual(point.high_id, str(point.high_ticks))
            self.assertEqual(point.disposition, "stored")

        self.clock.advance(FUTURE_TOLERANCE + SECOND)
        with Store(self.path, AIRPORTS) as store:
            collector = Collector(store, provider, self.clock)
            self.assertEqual(collector.stream_once(), "transport")
            latest = store.latest(self.clock.now)
            self.assertIn(("KORD", "arr"), latest)
            self.assertEqual(latest["KORD", "arr"]["report"], late)
            self.assertEqual(latest["KORD", "dep"]["report"], at_edge)
            self.assertEqual(latest["KMEM", "dep"]["report"], same_tick)
            self.assertNotIn(("KMEM", "combined"), latest)
            self.assertEqual(latest["KMEM", "arr"]["received_ticks"], received)
            self.assertEqual(store.checkpoint(), point)
            self.assertEqual(provider.calls[-1][2], str(NOW + edge - 1))

    def test_bulk_attempt_limit_is_independent_and_no_automatic_baseline_occurs(self):
        provider = Provider(self.clock)
        with self.new_store() as store:
            collector = Collector(store, provider, self.clock)
            for _ in range(5):
                self.assertEqual(collector.bootstrap(), "invalid-snapshot")
            self.assertEqual(collector.bootstrap(), "request-limit")
            self.assertEqual(collector.run(until=NOW + MINUTE), "baseline")
            self.assertEqual(len(provider.calls), 5)

    def test_trial_deadline_closes_transport_without_another_attempt(self):
        with self.new_store() as store:
            collector, provider = self.bootstrap(store)
            provider.streams.append([(40 * SECOND, encode_event(report(1)))])
            self.assertEqual(collector.run(until=NOW + 4 * SECOND), "deadline")
            self.assertEqual(self.clock.now, NOW + 4 * SECOND)
            self.assertEqual(provider.open_streams, 0)
            self.assertIsNone(store.checkpoint().high_id)


if __name__ == "__main__":
    unittest.main()
