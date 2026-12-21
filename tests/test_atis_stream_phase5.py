"""Review regressions and real socket tests for the synthetic ATIS path."""

import asyncio
import queue
import secrets
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from random import Random
from unittest.mock import patch

from scripts.atis_stream import publication
from scripts.atis_stream.collector import Collector, ResponseError
from scripts.atis_stream.loopback import Fixture, LoopbackProvider, RealClock
from scripts.atis_stream.ownership import CollectorBusy, CollectorLock
from scripts.atis_stream.reports import FRESHNESS, SECOND
from scripts.atis_stream.simulated import Clock, Provider, encode_event
from scripts.atis_stream.sse import Decoder
from scripts.atis_stream.static_read import ASSET_CACHE, HEAD_CACHE, StaticFiles, get
from scripts.atis_stream.store import Store

from test_atis_stream import AIRPORTS, NOW, report


class DurableTests(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.path = Path(folder, "ATIS.sqlite")

    def test_split_invalid_overlong_and_clamped_retry_lines(self):
        values = []
        decoder = Decoder(64, on_retry=values.append)
        packet = (
            b"retry: 00017500\r\nretry: +3\nretry: -1\nretry: 1 2\nretry:\n"
            b"retry: \xd9\xa1\nretry:" + b"0" * 90 + b"\nretry: 999999999999999\nretry: 0\n"
        )
        for byte in packet:
            self.assertEqual(list(decoder.feed(bytes((byte,)))), [])
        self.assertEqual(values, [17_500, 120_000, 0])

    def test_advisory_backoff_and_retry_after_survive_restart(self):
        clock = Clock(NOW)
        provider = Provider(clock)
        provider.snapshots.append([report(-1)])
        provider.streams.append([(0, b"retry: 20000\n\n")])
        with Store(self.path, AIRPORTS, create=True) as store:
            collector = Collector(store, provider, clock, rng=Random(1))
            self.assertEqual(collector.bootstrap(), "ready")
            self.assertEqual(collector.stream_once(), "transport")
            self.assertEqual(collector.ledger.not_before(), NOW + 20 * SECOND)
        provider.streams.append(ResponseError(503, retry_after="200"))
        with Store(self.path, AIRPORTS) as store:
            collector = Collector(store, provider, clock, rng=Random(1))
            self.assertEqual(collector.stream_once(), "backoff")
            clock.advance(20 * SECOND)
            self.assertEqual(collector.stream_once(), "transport")
            self.assertEqual(collector.ledger.not_before(), NOW + 220 * SECOND)
            self.assertEqual(store.retry_delay(), 20 * SECOND)
            clock.advance(200 * SECOND)
            provider.streams.append([(0, b"retry: 0\n\n")])
            self.assertEqual(collector.stream_once(), "transport")
            self.assertGreaterEqual(collector.ledger.not_before(), clock.now + 5 * SECOND)

    def test_v1_migrates_and_coverage_withdrawal_retains_existing_report(self):
        clock = Clock(NOW)
        provider = Provider(clock, stations=["KMEM", "KORD"])
        provider.snapshots.append([report(-1)])
        with Store(self.path, AIRPORTS, create=True) as store:
            collector = Collector(store, provider, clock)
            self.assertEqual(collector.bootstrap(), "ready")
            with store.transaction():
                store.db.execute("DROP TABLE coverage")
                store.db.execute("DROP TABLE stream_advice")
                store.db.execute("PRAGMA user_version=1")
        with Store(self.path, AIRPORTS) as store:
            collector = Collector(store, provider, clock)
            self.assertEqual(store.coverage(), (None, set()))
            self.assertEqual(collector.check_stations(), {"KMEM", "KORD"})
            clock.advance(SECOND)
            provider.station_responses.append([])
            self.assertEqual(collector.check_stations(), set())
            self.assertEqual(store.latest(clock.now)["KMEM", "arr"]["report"], report(-1))
        with Store(self.path, AIRPORTS) as store:
            self.assertEqual(store.coverage(), (NOW + SECOND, set()))
            self.assertEqual(store.checkpoint().state, "ready")

    def test_failed_station_refresh_keeps_last_valid_check(self):
        clock = Clock(NOW)
        provider = Provider(clock, stations=["KMEM", "KORD", "ZZZZ"])
        with Store(self.path, AIRPORTS, create=True) as store:
            collector = Collector(store, provider, clock)
            self.assertEqual(collector.check_stations(), {"KMEM", "KORD"})
            clock.advance(SECOND)
            provider.station_responses.append(["invalid"])
            self.assertEqual(collector.check_stations(), "invalid-stations")
        with Store(self.path, AIRPORTS) as store:
            self.assertEqual(store.coverage(), (NOW, {"KMEM", "KORD", "ZZZZ"}))


class LoopbackTests(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.path = Path(folder, "ATIS.sqlite")

    def fixture(self):
        # Past static timestamps are valid synthetic reports. The real receipt clock is independent.
        fixture = self.enterContext(Fixture(snapshot=[report(-1)], stations=["KMEM", "KORD"]))
        return fixture

    def collector(self, fixture, **kwargs):
        clock = RealClock()
        provider = LoopbackProvider(fixture.port, clock)
        self.enterContext(provider.session())
        store = self.enterContext(Store(self.path, AIRPORTS, create=True))
        collector = Collector(store, provider, clock, **kwargs)
        self.assertEqual(collector.bootstrap(), "ready")
        return collector

    def test_socket_split_frame_and_interruption_keep_only_complete_event(self):
        fixture = self.fixture()
        incoming = encode_event(report(1))
        fixture.streams.append(
            [
                (0.01, incoming[:9]),
                (0.02, incoming[9:]),
                (0.01, encode_event(report(2))[:-2]),
                (0, None),
            ]
        )
        collector = self.collector(fixture)
        self.assertEqual(collector.check_stations(), {"KMEM", "KORD"})
        self.assertEqual(collector.stream_once(), "transport")
        self.assertEqual(collector.store.checkpoint().high_id, str(NOW + 1))
        self.assertEqual(
            collector.store.latest(collector.clock.now)["KMEM", "arr"]["report"], report(1)
        )
        self.assertEqual([call[0] for call in fixture.calls], ["/all", "/stations", "/stream"])
        self.assertEqual(
            fixture.calls[-1][1:],
            ({"airports": ["KMEM,KORD"]}, collector.store.resume(collector.clock.now).cursor),
        )

    def test_transport_silence(self):
        fixture = self.fixture()
        fixture.streams.append([(0.6, b": keepalive\n\n")])
        collector = self.collector(fixture, silence=SECOND // 5)
        self.assertEqual(collector.stream_once(), "silence")
        self.assertIsNone(collector.store.checkpoint().high_id)

    def test_slow_drip_cannot_keep_frame_open(self):
        fixture = self.fixture()
        fixture.streams.append([(0, b"data: ")] + [(0.04, b"a")] * 20)
        collector = self.collector(fixture, silence=SECOND // 3, frame_limit=SECOND // 5)
        self.assertEqual(collector.stream_once(), "frame-timeout")
        self.assertIsNone(collector.store.checkpoint().high_id)

    def test_real_cancellation_interrupts_blocked_read_and_accounts_attempt(self):
        fixture = self.fixture()
        fixture.streams.append([(2, b": waiting\n\n")])
        collector = self.collector(fixture)
        timer = threading.Timer(0.15, collector.clock.cancel.set)
        timer.start()
        try:
            start = collector.clock.now
            self.assertEqual(collector.stream_once(), "cancelled")
            self.assertLess(collector.clock.now - start, SECOND)
        finally:
            timer.cancel()
            timer.join()
        self.assertEqual(collector.ledger.counts(), {"all": 1, "initial": 1})
        self.assertEqual(
            collector.store.db.execute(
                "SELECT outcome FROM attempts WHERE category='initial'"
            ).fetchone(),
            ("cancelled",),
        )

    def test_retry_wait_rechecks_clock_after_an_early_event_wait(self):
        clock = RealClock()
        with (
            patch.object(RealClock, "now", new_callable=unittest.mock.PropertyMock) as now,
            patch.object(clock.cancel, "wait", return_value=False) as wait,
        ):
            now.side_effect = (NOW, NOW, NOW + SECOND - 1, NOW + SECOND)
            clock.advance(SECOND)
        self.assertEqual(wait.call_count, 2)

    def test_collector_kill_releases_cross_database_gate_and_recovers_real_socket(self):
        fixture = self.fixture()
        fixture.streams.append([(0, encode_event(report(1))), (30, b": wait\n\n")])
        child_code = """
from pathlib import Path
import sys
from scripts.atis_stream.collector import Collector
from scripts.atis_stream.loopback import LoopbackProvider, RealClock
from scripts.atis_stream.store import Store
clock = RealClock()
provider = LoopbackProvider(int(sys.argv[1]), clock)
with provider.session(), Store(Path(sys.argv[2]), ('KMEM', 'KORD'), create=True) as store:
    collector = Collector(store, provider, clock, on_stored=lambda _: print('committed', flush=True))
    assert collector.bootstrap() == 'ready'
    collector.stream_once()
"""
        with subprocess.Popen(
            [sys.executable, "-B", "-c", child_code, str(fixture.port), str(self.path)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        ) as process:
            output = queue.Queue()
            reader = threading.Thread(
                target=lambda: output.put(process.stdout.readline()), daemon=True
            )
            reader.start()
            try:
                self.assertEqual(output.get(timeout=10).strip(), "committed")
                alternate = self.path.with_name("alternate.sqlite")
                contender = LoopbackProvider(fixture.port, RealClock())
                with self.assertRaises(CollectorBusy):
                    with contender.session(), Store(alternate, AIRPORTS, create=True):
                        self.fail("An alternate database bypassed the process fence")
                self.assertFalse(alternate.exists())
            finally:
                if process.poll() is None:
                    process.kill()
                process.wait(timeout=5)
                reader.join(timeout=2)
        clock = RealClock()
        provider = LoopbackProvider(fixture.port, clock)
        fixture.streams.append(
            [(0, encode_event(report(1))), (0, encode_event(report(2))), (0, None)]
        )
        with provider.session(), Store(self.path, AIRPORTS) as store:
            collector = Collector(store, provider, clock)
            self.assertEqual(store.checkpoint().high_id, str(NOW + 1))
            uncertain = store.db.execute(
                "SELECT outcome FROM attempts WHERE category='initial'"
            ).fetchone()
            self.assertEqual(uncertain, ("uncertain",))
            clock.advance(max(0, collector.ledger.not_before() - clock.now))
            self.assertEqual(collector.stream_once(), "transport")
            self.assertEqual(store.checkpoint().high_id, str(NOW + 2))
            self.assertEqual(collector.ledger.counts(), {"all": 1, "initial": 1, "reconnect": 1})

    def test_no_arbitrary_endpoint_redirect_or_connection_without_fence(self):
        fixture = self.fixture()
        clock = RealClock()
        with self.assertRaises(ValueError):
            LoopbackProvider("https://example.invalid", clock)
        provider = LoopbackProvider(fixture.port, clock)
        with self.assertRaises(RuntimeError):
            provider.snapshot()
        self.assertEqual(fixture.calls, [])
        fixture.streams.append(ResponseError(302))
        collector = self.collector(fixture)
        self.assertEqual(collector.stream_once(), "halted")
        self.assertEqual([call[0] for call in fixture.calls], ["/all", "/stream"])


class PublicationTests(unittest.IsolatedAsyncioTestCase):
    def apply_generation(self, reader, generation, at, checked, stations):
        value = {
            "schema": publication.SCHEMA,
            "generation": generation,
            "publishedTicks": str(at),
            "coverageCheckedTicks": None if checked is None else str(checked),
            "stations": stations,
        }
        body = publication.encode(value)
        head = {key: value[key] for key in ("schema", "generation", "publishedTicks")}
        head.update(asset=publication.asset_name(body), bytes=len(body))
        self.assertTrue(reader.update(publication.encode(head), lambda _: publication.pack(body)))
        self.assertEqual(reader.value, value)

    def test_reader_orders_checked_coverage_per_in_scope_station(self):
        reader = publication.LastGood()
        arrival = {"source": report(0), "receivedTicks": str(NOW), "conflicted": False}

        def apply(generation, checked, incoming, expected, reports=None):
            stations = {
                airport: {"coverage": coverage, "reports": (reports or {}).get(airport, {})}
                for airport, coverage in incoming.items()
            }
            self.apply_generation(reader, generation, NOW + generation, checked, stations)
            for airport, coverage in expected.items():
                self.assertEqual(reader.station(airport, NOW)["coverage"], coverage)

        off, on = "unconfigured", "configured"
        apply(1, 950, {"KMEM": off}, {"KMEM": off})
        # Older coverage cannot undo a withdrawal, but new reports and new stations still apply.
        apply(
            2,
            800,
            {"KMEM": on, "KORD": on},
            {"KMEM": off, "KORD": on},
            {"KMEM": {"arr": arrival}},
        )
        self.assertEqual(reader.station("KMEM", NOW)["reports"]["arr"], {**arrival, "stale": False})
        # An intermediate check is newer for KORD but still older for KMEM.
        apply(3, 900, {"KMEM": on, "KORD": off}, {"KMEM": off, "KORD": off})
        apply(4, 950, {"KMEM": on}, {"KMEM": on, "KORD": "unknown"})
        # Re-entry starts fresh; a regressed check cannot withdraw previously configured KMEM.
        apply(5, 850, {"KMEM": off, "KORD": on}, {"KMEM": on, "KORD": on})
        apply(6, 1000, {"KMEM": off}, {"KMEM": off})
        apply(7, 1001, {"KMEM": on}, {"KMEM": on})
        apply(8, None, {"KMEM": "unknown"}, {"KMEM": "unknown"})
        apply(9, 0, {"KMEM": off}, {"KMEM": off})

    def test_reader_retains_per_type_without_refreshing_or_resurrecting_stations(self):
        reader = publication.LastGood()

        def apply(generation, at, stations, *, checked=True):
            self.apply_generation(reader, generation, at, at if checked else None, stations)

        def record(delta, kind, received, text="synthetic alpha"):
            return {
                "source": report(delta, kind=kind, text=text),
                "receivedTicks": str(received),
                "conflicted": False,
            }

        old = {kind: record(0, kind, NOW) for kind in ("arr", "dep", "combined")}
        apply(1, NOW, {"KMEM": {"coverage": "configured", "reports": old}})
        at = NOW + FRESHNESS + SECOND
        new = {
            "arr": record(-1, "arr", at),
            "dep": record(at - NOW, "dep", at),
        }
        apply(2, at, {"KMEM": {"coverage": "unconfigured", "reports": new}})
        state = reader.station("KMEM", at)
        self.assertEqual(state["coverage"], "unconfigured")
        for kind in ("arr", "combined"):
            self.assertEqual(state["reports"][kind], {**old[kind], "stale": True})
        self.assertEqual(state["reports"]["dep"], {**new["dep"], "stale": False})

        duplicate = record(0, "arr", at)
        conflict = record(0, "combined", at, "different at same time")
        reports = {"arr": duplicate, "combined": conflict}
        apply(3, at, {"KMEM": {"coverage": "unknown", "reports": reports}}, checked=False)
        state = reader.station("KMEM", at)
        self.assertEqual(state["coverage"], "unknown")
        self.assertEqual(state["reports"]["arr"], {**old["arr"], "stale": True})
        self.assertEqual(
            state["reports"]["combined"], {**old["combined"], "stale": True, "conflicted": True}
        )
        apply(4, at, {"KORD": {"coverage": "configured", "reports": {}}})
        self.assertEqual(
            reader.station("KMEM", at), {"coverage": "unknown", "state": "unknown", "reports": {}}
        )
        apply(5, at, {"KMEM": {"coverage": "configured", "reports": {}}})
        self.assertEqual(reader.station("KMEM", at)["state"], "missing")

    async def test_authenticated_integrity_cache_failure_restart_and_stale_retention(self):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        key = secrets.token_bytes(32)
        publisher = publication.Publication(folder, key)
        clock = Clock(NOW)
        provider = Provider(clock, stations=["KMEM", "KORD"])
        provider.snapshots.append([report(-1)])
        with Store(folder / "source.sqlite", AIRPORTS, create=True) as store:
            collector = Collector(store, provider, clock)
            self.assertEqual(collector.bootstrap(), "ready")
            body = publication.snapshot(store, 1, NOW)
            with self.assertRaises(PermissionError):
                publisher.install(body, publication.authenticate(key, body + b" "))
            with CollectorLock(folder / publication.HEAD, suffix=".publisher.lock"):
                with self.assertRaises(CollectorBusy):
                    publisher.install(body, publication.authenticate(key, body))
            first = publisher.install(body, publication.authenticate(key, body))
            collector.check_stations()
            second_body = publication.snapshot(store, 2, NOW)
            provider.station_responses.append([])
            collector.check_stations()
            third_body = publication.snapshot(store, 3, NOW + 1)
            replay = publication.snapshot(store, 1, NOW + 2)
        server = await StaticFiles(folder).listen()
        async with server:
            port = server.sockets[0].getsockname()[1]
            code, headers, raw_first = await get(port, publication.HEAD)
            self.assertEqual((code, headers["cache-control"]), (200, HEAD_CACHE))
            self.assertEqual((await get(port, publication.HEAD, etag=headers["etag"]))[0], 304)
            _, headers, first_asset = await get(port, first["asset"])
            self.assertEqual(headers["cache-control"], ASSET_CACHE)
            self.assertEqual(headers["content-encoding"], "gzip")
            self.assertEqual(
                publication.asset_name(publication.unpack(first_asset)), first["asset"]
            )
            self.assertEqual(len(publication.unpack(first_asset)), first["bytes"])
            self.assertEqual((await get(port, first["asset"], etag=headers["etag"]))[0], 304)
            self.assertEqual((await get(port, "source.sqlite"))[0], 404)
            self.assertEqual((await get(port, publication.HEAD, method="HEAD"))[2], b"")
            reader = publication.LastGood()
            self.assertTrue(reader.update(raw_first, lambda _: first_asset))
            self.assertEqual(reader.station("KORD", NOW)["state"], "unknown")

            write_atomic = publication.write_atomic

            def fail_head(path, data):
                if path.name == publication.HEAD:
                    raise PermissionError("Simulated Windows head replacement failure")
                write_atomic(path, data)

            second_auth = publication.authenticate(key, second_body)
            with (
                patch.object(publication, "write_atomic", fail_head),
                self.assertRaises(PermissionError),
            ):
                publisher.install(second_body, second_auth)
            self.assertEqual((await get(port, publication.HEAD))[2], raw_first)

            restarted = publication.Publication(folder, key)
            second = restarted.install(second_body, second_auth)
            self.assertEqual(restarted.install(second_body, second_auth), second)
            with self.assertRaises(ValueError):
                restarted.install(replay, publication.authenticate(key, replay))
            _, _, current = await get(port, publication.HEAD)
            _, _, payload = await get(port, second["asset"])
            self.assertFalse(reader.update(current, lambda _: payload[:-1] + b"!"))
            self.assertFalse(reader.update(current, lambda _: b""))
            missing = publication.read_head(current)
            missing["generation"] += 1
            self.assertFalse(reader.update(publication.encode(missing), lambda _: payload))
            self.assertEqual(reader.head, first)
            self.assertTrue(reader.update(current, lambda _: payload))
            self.assertEqual(reader.station("KORD", NOW)["state"], "missing")
            self.assertFalse(reader.update(raw_first, lambda _: first_asset))
            third = restarted.install(third_body, publication.authenticate(key, third_body))
            _, _, payload = await get(port, third["asset"])
            self.assertTrue(
                reader.update((await get(port, publication.HEAD))[2], lambda _: payload)
            )
            state = reader.station("KMEM", NOW + FRESHNESS + SECOND)
            self.assertEqual(state["coverage"], "unconfigured")
            self.assertTrue(state["reports"]["arr"]["stale"])
            self.assertEqual(state["reports"]["arr"]["source"], report(-1))
