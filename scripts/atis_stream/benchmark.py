"""Native synthetic ATIS pipeline and concurrent static-read benchmark."""

import argparse
import asyncio
import json
import math
import os
import platform
import secrets
import sys
import tempfile
import time
from collections import Counter
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from random import Random

from . import publication
from .collector import Collector
from .loopback import Fixture, LoopbackProvider, RealClock
from .reports import REPORT_TYPES, airport_catalog
from .simulated import encode_event
from .static_read import StaticFiles, get
from .store import Store

LOADS = (500, 1000)
WORDS = tuple(f"synthetic-{index:03d}" for index in range(256))


def samples(airports, timestamp, *, seed):
    rng = Random(seed)
    return [
        {
            "airport": airport,
            "type": kind,
            "updatedAt": timestamp,
            "code": None,
            "time": None,
            "datis": "SIMULATION ONLY " + " ".join(rng.choices(WORDS, k=28)),
        }
        for airport in airports
        for kind in sorted(REPORT_TYPES)
    ]


def memory():
    if os.name != "nt":
        import resource

        rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return {"peak_rss_bytes": rss * 1024 if sys.platform.startswith("linux") else rss}

    import ctypes
    from ctypes import wintypes

    class Counters(ctypes.Structure):
        _fields_ = [("size", wintypes.DWORD), ("faults", wintypes.DWORD)] + [
            (name, ctypes.c_size_t)
            for name in (
                "peak_rss",
                "rss",
                "peak_paged_pool",
                "paged_pool",
                "peak_nonpaged_pool",
                "nonpaged_pool",
                "pagefile",
                "peak_pagefile",
            )
        ]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    kernel.GetProcessHandleCount.argtypes = (wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD))
    psapi = ctypes.WinDLL("psapi", use_last_error=True)
    psapi.GetProcessMemoryInfo.argtypes = (
        wintypes.HANDLE,
        ctypes.POINTER(Counters),
        wintypes.DWORD,
    )
    current = kernel.GetCurrentProcess()
    counters = Counters()
    counters.size = ctypes.sizeof(counters)
    handles = wintypes.DWORD()
    if not psapi.GetProcessMemoryInfo(current, ctypes.byref(counters), counters.size):
        raise ctypes.WinError(ctypes.get_last_error())
    if not kernel.GetProcessHandleCount(current, ctypes.byref(handles)):
        raise ctypes.WinError(ctypes.get_last_error())
    return {
        "rss_bytes": counters.rss,
        "peak_rss_bytes": counters.peak_rss,
        "handles": handles.value,
    }


def run_collector(port, folder):
    """Execute in a dedicated process so client contention is excluded from CPU counts."""
    path = folder / "reports.sqlite"
    clock = RealClock()
    provider = LoopbackProvider(port, clock)
    airports = tuple(sorted(airport_catalog().values()))
    key = secrets.token_bytes(32)
    publisher = publication.Publication(folder, key)
    stored = []
    with provider.session(), Store(path, airports, create=True) as cache:
        collector = Collector(
            cache, provider, clock, on_stored=lambda _: stored.append(time.perf_counter_ns())
        )
        bootstrap_start = time.perf_counter_ns()
        bootstrap_cpu = time.process_time_ns()
        if collector.bootstrap() != "ready" or collector.check_stations() != set(airports):
            raise RuntimeError("Synthetic acquisition initialization failed")
        body = publication.snapshot(cache, 1, clock.now)
        publisher.install(body, publication.authenticate(key, body))
        print(
            json.dumps(
                {
                    "bootstrap_ms": (time.perf_counter_ns() - bootstrap_start) / 1e6,
                    "bootstrap_cpu_ms": (time.process_time_ns() - bootstrap_cpu) / 1e6,
                    **memory(),
                }
            ),
            flush=True,
        )
        if sys.stdin.readline().strip() != "start":
            return
        start = time.perf_counter_ns()
        cpu = time.process_time_ns()
        if collector.stream_once() != "transport" or not stored:
            raise RuntimeError("Synthetic benchmark stream did not finish with a committed update")
        after_stream = time.perf_counter_ns()
        stream_cpu = time.process_time_ns() - cpu
        body = publication.snapshot(cache, 2, clock.now)
        head = publisher.install(body, publication.authenticate(key, body))
        published = time.perf_counter_ns()
        print(
            json.dumps(
                {
                    "stored": stored,
                    "published": published,
                    "stream_ms": (after_stream - start) / 1e6,
                    "stream_cpu_ms": stream_cpu / 1e6,
                    "publish_cpu_ms": (time.process_time_ns() - cpu - stream_cpu) / 1e6,
                    "raw_bytes": len(body),
                    "asset_bytes": (folder / head["asset"]).stat().st_size,
                    "head_bytes": len(publication.encode(head)),
                    "db_bytes": path.stat().st_size,
                    "wal_bytes": path.with_name(path.name + "-wal").stat().st_size,
                    **memory(),
                }
            ),
            flush=True,
        )


async def crowd(port, clients, *, published=None):
    counters = Counter()
    durations = []

    async def poll(client):
        state, tag = client
        try:
            status, headers, raw = await get(port, publication.HEAD, etag=tag)
            counters[f"head_{status}"] += 1
            if status == 304 and state.head is not None and headers.get("etag") == tag:
                return
            if status != 200:
                raise ValueError("Missing head")
            head = publication.read_head(raw)
            status, response, asset = await get(port, head["asset"])
            counters[f"asset_{status}"] += 1
            if (
                status != 200
                or response.get("content-encoding") != "gzip"
                or not state.update(raw, lambda _: asset)
            ):
                raise ValueError("Unverified generation")
            client[1] = headers["etag"]
            if published is not None:
                if head["generation"] != 2:
                    raise ValueError("Reader still on the old generation")
                durations.append((time.perf_counter_ns() - published) / 1e6)
        except (OSError, EOFError, ValueError, KeyError) as exc:
            counters[f"error_{type(exc).__name__}"] += 1

    ready = asyncio.Event()

    async def wait_then_poll(client):
        await ready.wait()
        await poll(client)

    tasks = [asyncio.create_task(wait_then_poll(client)) for client in clients]
    await asyncio.sleep(0)
    ready.set()
    await asyncio.gather(*tasks)
    return counters, durations


async def serve(folder):
    async with await StaticFiles(folder).listen() as server:
        print(server.sockets[0].getsockname()[1], flush=True)
        await asyncio.to_thread(sys.stdin.readline)


@asynccontextmanager
async def subprocess_role(*args):
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        "-B",
        "-m",
        __spec__.name,
        *args,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
    )
    try:
        yield process
    finally:
        if process.returncode is None:
            process.stdin.close()
            try:
                await asyncio.wait_for(process.wait(), 3)
            except TimeoutError:
                process.kill()
                await process.wait()
    if process.returncode != 0:
        raise RuntimeError(f"Synthetic {args[0]} subprocess exited with {process.returncode}")


async def trial(readers, folder):
    airports = tuple(sorted(airport_catalog().values()))
    now = datetime.now(timezone.utc)
    baseline = samples(airports, (now - timedelta(seconds=60)).isoformat(), seed=98)
    updates = samples(airports[:4], now.isoformat(), seed=125)
    emitted = []

    def packet(report):
        wire = encode_event(report)

        def emit():
            emitted.append(time.perf_counter_ns())
            return wire

        return emit

    with Fixture(snapshot=baseline, stations=airports) as fixture:
        # Two idle seconds with real keepalives, then 12 updates and a disconnect.
        packets = [(0.25, b": synthetic keepalive\r\n\r\n")] * 8
        fixture.streams.append(
            packets + [(0.005, packet(report)) for report in updates] + [(0, None)]
        )
        async with subprocess_role("--static", str(folder)) as server:
            port = int(await asyncio.wait_for(server.stdout.readline(), 15))
            async with subprocess_role("--collector", str(fixture.port), str(folder)) as process:
                startup = json.loads(await asyncio.wait_for(process.stdout.readline(), 15))
                clients = [[publication.LastGood(), None] for _ in range(readers)]
                cold, _ = await crowd(port, clients)
                process.stdin.write(b"start\n")
                await process.stdin.drain()
                run = json.loads(await asyncio.wait_for(process.stdout.readline(), 15))
                changed, observed = await crowd(port, clients, published=run["published"])
                conditional_started = time.perf_counter_ns()
                cached, _ = await crowd(port, clients)
                conditional_ms = (time.perf_counter_ns() - conditional_started) / 1e6
                counts = {"cold": dict(cold), "changed": dict(changed), "conditional": dict(cached)}
                if len(emitted) != len(updates) or len(run["stored"]) != len(updates):
                    raise RuntimeError("Synthetic event loss")
                expected = {"head_200": readers, "asset_200": readers}
                result = {
                    "counts": counts,
                    "acquisition_ms": [
                        (end - start) / 1e6
                        for start, end in zip(emitted, run["stored"], strict=True)
                    ],
                    "publication_ms": (run["published"] - run["stored"][-1]) / 1e6,
                    "observation_ms": observed,
                    "conditional_wall_ms": conditional_ms,
                    "startup": startup,
                    "resources": {
                        key: value
                        for key, value in run.items()
                        if key not in {"stored", "published"}
                    },
                    "passed": cold == expected
                    and changed == expected
                    and cached == {"head_304": readers}
                    and len(observed) == readers,
                }
            return result


def percentiles(values, *, expected=None):
    ordered = sorted(values)
    count = len(ordered) if expected is None else expected
    if not count:
        return {"n": 0}
    ranks = {p: math.ceil(p / 100 * count) for p in (50, 95, 99, 100)}
    return {
        "n": count,
        "failed": count - len(ordered),
        **{
            f"p{p}": round(ordered[rank - 1], 3) if rank <= len(ordered) else "unbounded"
            for p, rank in ranks.items()
        },
    }


def capacity(readers, *, head_bytes, asset_bytes):
    # Worst steady residency, one new generation every ten minutes, head every two.
    publishes = 144
    head_reads = readers * 720
    asset_reads = readers * publishes
    reads = head_reads + asset_reads
    transfer = head_reads * (head_bytes + 2000) + asset_reads * (asset_bytes + 2000)
    return {
        "head_reads_day": head_reads,
        "asset_reads_day": asset_reads,
        "total_reads_day": reads,
        "wire_estimate_bytes_day": transfer,
        "wire_estimate_bytes_30d": transfer * 30,
        "retained_asset_bytes_one_day": (publishes + 1) * asset_bytes + head_bytes,
        "assets_per_retaining_version": publishes + 2,
        "custom_worker_reads_day": 0,
        "writer_invocations_day_if_used": publishes,
        "worker_headroom_70pct_other_invocations_day_if_writer_used": 70_000 - publishes,
        "worker_reads_if_routed_through_script_day": reads + publishes,
        "r2_standard_class_a_30d_if_used": 2 * publishes * 30,
        "r2_standard_class_b_30d_no_cache_if_used": reads * 30,
    }


async def benchmark(rounds):
    summary = {
        "host": platform.node(),
        "os": platform.platform(),
        "python": platform.python_version(),
        "logical_cpu": os.cpu_count(),
        "rounds_per_load": rounds,
        "loads": {},
    }
    failed = False
    for readers in LOADS:
        trials = []
        for _ in range(rounds):
            with tempfile.TemporaryDirectory(prefix="spatchin-atis-benchmark-") as folder:
                trials.append(await trial(readers, Path(folder)))
        resources = [result["resources"] for result in trials]
        failed |= not all(result["passed"] for result in trials)
        summary["loads"][readers] = {
            "counts_per_round": [result["counts"] for result in trials],
            "acquisition_to_storage_ms": percentiles(
                [ms for result in trials for ms in result["acquisition_ms"]]
            ),
            "storage_to_publication_ms": percentiles(
                [result["publication_ms"] for result in trials]
            ),
            "publication_to_verified_reader_ms": percentiles(
                [ms for result in trials for ms in result["observation_ms"]],
                expected=readers * rounds,
            ),
            "conditional_burst_wall_ms": percentiles(
                [result["conditional_wall_ms"] for result in trials]
            ),
            "startup_per_round": [result["startup"] for result in trials],
            "collector_per_round": resources,
            "new_generation_capacity": capacity(
                readers,
                head_bytes=max(r["head_bytes"] for r in resources),
                asset_bytes=max(r["asset_bytes"] for r in resources),
            ),
        }
    print(json.dumps(summary, indent=2), flush=True)
    return int(failed)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rounds", type=int, default=3, choices=range(1, 11))
    parser.add_argument("--collector", nargs=2, help=argparse.SUPPRESS)
    parser.add_argument("--static", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.collector:
        run_collector(int(args.collector[0]), Path(args.collector[1]))
    elif args.static:
        asyncio.run(serve(Path(args.static)))
    else:
        sys.exit(asyncio.run(benchmark(args.rounds)))
