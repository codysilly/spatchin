"""Rehearse NMS baseline replacement using only synthetic inputs on native Windows."""

import argparse
from collections import Counter
from contextlib import contextmanager
import ctypes as C
from ctypes import wintypes as W
from datetime import timedelta
import gzip
import hashlib
import json
from pathlib import Path
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from tests.test_initial_load_airport_associations import document, event, member
from tests.test_nms_baseline_candidate import envelope, feature
from tests.test_nms_baseline_replacement import Scenario
from tests.test_nms_operations import LocalPages
from associate_initial_load_airports import associate_bytes
from c070_notam_partition import load_versioned_registry
from nms_baseline_candidate import (
    InitialCandidateSink,
    REQUIRED_ACTIVATION_GATES,
    production_state_values,
    promote_baseline,
    reconcile_delta,
)
from nms_refresh import Store, encode
from nms_refresh_contract import instant, stamp
import nms_baseline_replacement as replacement

MIB = 1024**2
GIB = 1024**3
SIZE = C.c_size_t
PTR = C.c_void_p


class Performance(C.Structure):
    _fields_ = (
        [("size", W.DWORD)]
        + [
            (name, SIZE)
            for name in (
                "commit",
                "limit",
                "peak",
                "physical_total",
                "physical_available",
                "cache",
                "kernel_total",
                "kernel_paged",
                "kernel_nonpaged",
                "page_size",
            )
        ]
        + [(name, W.DWORD) for name in ("handles", "processes", "threads")]
    )


class Memory(C.Structure):
    _fields_ = [("size", W.DWORD), ("faults", W.DWORD)] + [
        (name, SIZE)
        for name in (
            "peak_working_set",
            "working_set",
            "peak_paged_pool",
            "paged_pool",
            "peak_nonpaged_pool",
            "nonpaged_pool",
            "pagefile",
            "peak_pagefile",
            "private_commit",
        )
    ]


class JobProcesses(C.Structure):
    _fields_ = [
        ("assigned", W.DWORD),
        ("count", W.DWORD),
        ("pids", SIZE * 128),
    ]


class JobBasicLimits(C.Structure):
    _fields_ = [
        ("process_time", C.c_longlong),
        ("job_time", C.c_longlong),
        ("flags", W.DWORD),
        ("min_working", SIZE),
        ("max_working", SIZE),
        ("active_limit", W.DWORD),
        ("affinity", SIZE),
        ("priority", W.DWORD),
        ("scheduling", W.DWORD),
    ]


class JobLimits(C.Structure):
    _fields_ = [
        ("basic", JobBasicLimits),
        ("io", C.c_ulonglong * 6),
        ("process_limit", SIZE),
        ("job_limit", SIZE),
        ("process_peak", SIZE),
        ("job_peak", SIZE),
    ]


def native(library, function, result, *args):
    api = getattr(C.WinDLL(library, use_last_error=True), function)
    api.restype = result
    api.argtypes = args
    return api


class Monitor:
    def __init__(self):
        self.performance = native(
            "psapi", "GetPerformanceInfo", W.BOOL, C.POINTER(Performance), W.DWORD
        )
        self.memory = native(
            "psapi", "GetProcessMemoryInfo", W.BOOL, W.HANDLE, C.POINTER(Memory), W.DWORD
        )
        self.open_process = native("kernel32", "OpenProcess", W.HANDLE, W.DWORD, W.BOOL, W.DWORD)
        self.close = native("kernel32", "CloseHandle", W.BOOL, W.HANDLE)
        self.create_job = native("kernel32", "CreateJobObjectW", W.HANDLE, PTR, W.LPCWSTR)
        self.set_job = native(
            "kernel32", "SetInformationJobObject", W.BOOL, W.HANDLE, C.c_int, PTR, W.DWORD
        )
        self.query_job = native(
            "kernel32", "QueryInformationJobObject", W.BOOL, W.HANDLE, C.c_int, PTR, W.DWORD, PTR
        )
        self.assign_job = native("kernel32", "AssignProcessToJobObject", W.BOOL, W.HANDLE, W.HANDLE)

    def system(self):
        value = Performance(C.sizeof(Performance))
        if not self.performance(C.byref(value), value.size):
            raise C.WinError(C.get_last_error())
        return {
            "commit_headroom": (value.limit - value.commit) * value.page_size,
            "commit_limit": value.limit * value.page_size,
            "physical_available": value.physical_available * value.page_size,
            "physical_total": value.physical_total * value.page_size,
        }

    @contextmanager
    def job(self, child, limit):
        job = self.create_job(None, None)
        if not job:
            raise C.WinError(C.get_last_error())
        try:
            limits = JobLimits()
            limits.basic.flags = 0x2200  # JOB_MEMORY and KILL_ON_JOB_CLOSE
            limits.job_limit = limit
            if not self.set_job(job, 9, C.byref(limits), C.sizeof(limits)) or not self.assign_job(
                job, int(child._handle)
            ):
                raise C.WinError(C.get_last_error())
            yield job
        finally:
            self.close(job)

    def job_peak(self, job):
        limits = JobLimits()
        if not self.query_job(job, 9, C.byref(limits), C.sizeof(limits), None):
            raise C.WinError(C.get_last_error())
        return limits.job_peak

    def tree(self, job, root):
        processes = JobProcesses()
        if not self.query_job(job, 3, C.byref(processes), C.sizeof(processes), None):
            raise C.WinError(C.get_last_error())
        working = private = root_peak = root_commit_peak = 0
        for pid in processes.pids[: processes.count]:
            handle = self.open_process(0x1000, False, pid)  # QUERY_LIMITED_INFORMATION
            if handle:
                try:
                    counters = Memory(C.sizeof(Memory))
                    if self.memory(handle, C.byref(counters), counters.size):
                        working += counters.working_set
                        private += counters.private_commit
                        if pid == root:
                            root_peak = counters.peak_working_set
                            root_commit_peak = counters.peak_pagefile
                finally:
                    self.close(handle)
        return working, private, root_peak, root_commit_peak, processes.count


class Vfs(C.Structure):
    _fields_ = [
        ("version", C.c_int),
        ("file_size", C.c_int),
        ("path_size", C.c_int),
        ("next", PTR),
        ("name", C.c_char_p),
        ("application", PTR),
    ] + [
        (name, PTR)
        for name in (
            "open",
            "delete",
            "access",
            "full_path",
            "dl_open",
            "dl_error",
            "dl_sym",
            "dl_close",
            "randomness",
            "sleep",
            "current_time",
            "last_error",
            "current_time64",
            "set_call",
            "get_call",
            "next_call",
        )
    ]


class IoMethods(C.Structure):
    _fields_ = [("version", C.c_int)] + [
        (name, PTR)
        for name in (
            "close",
            "read",
            "write",
            "truncate",
            "sync",
            "file_size",
            "lock",
            "unlock",
            "check_reserved",
            "file_control",
            "sector_size",
            "device_characteristics",
            "shm_map",
            "shm_lock",
            "shm_barrier",
            "shm_unmap",
            "fetch",
            "unfetch",
        )
    ]


@contextmanager
def sqlite_write_counts():
    """Count successful SQLite VFS xWrite bytes by file type in the synthetic child."""
    import _sqlite3

    dll = C.CDLL(str(Path(_sqlite3.__file__).with_name("sqlite3.dll")))
    dll.sqlite3_vfs_find.argtypes = [C.c_char_p]
    dll.sqlite3_vfs_find.restype = C.POINTER(Vfs)
    dll.sqlite3_vfs_register.argtypes = [C.POINTER(Vfs), C.c_int]
    dll.sqlite3_vfs_unregister.argtypes = [C.POINTER(Vfs)]
    original = dll.sqlite3_vfs_find(None)
    proxy = Vfs.from_buffer_copy(original.contents)
    proxy.name = b"spatchin-synthetic-write-counter"
    open_api = C.CFUNCTYPE(C.c_int, C.POINTER(Vfs), PTR, PTR, C.c_int, C.POINTER(C.c_int))
    write_api = C.CFUNCTYPE(C.c_int, PTR, PTR, C.c_int, C.c_longlong)
    close_api = C.CFUNCTYPE(C.c_int, PTR)
    original_open = open_api(proxy.open)
    methods = {}
    counts = Counter()

    @write_api
    def write(file, data, nbytes, offset):
        _, _, underlying, name, _ = methods[file]
        result = underlying(file, data, nbytes, offset)
        if result == 0:
            counts[name] += nbytes
        return result

    @close_api
    def close(file):
        _, _, _, _, underlying = methods.pop(file)
        return underlying(file)

    @open_api
    def open_file(_vfs, name, file, flags, out_flags):
        result = original_open(original, name, file, flags, out_flags)
        target = "database" if flags & 0x100 else "rollback_journal" if flags & 0x800 else None
        if result == 0 and target:
            pointer = C.cast(file, C.POINTER(C.POINTER(IoMethods)))
            underlying = pointer[0].contents
            wrapped = IoMethods.from_buffer_copy(underlying)
            wrapped.write, wrapped.close = C.cast(write, PTR).value, C.cast(close, PTR).value
            address = C.pointer(wrapped)
            methods[file] = (
                wrapped,
                address,
                write_api(underlying.write),
                target,
                close_api(underlying.close),
            )
            pointer[0] = address
        return result

    proxy.open = C.cast(open_file, PTR).value
    if dll.sqlite3_vfs_register(C.byref(proxy), 1):
        raise RuntimeError("Could not install SQLite synthetic write counter")
    try:
        yield counts
    finally:
        if (
            methods
            or dll.sqlite3_vfs_register(original, 1)
            or dll.sqlite3_vfs_unregister(C.byref(proxy))
        ):
            raise RuntimeError("Could not release SQLite synthetic write counter")


def dataset(number, associated, padding, private_padding, prefix):
    registry = sorted(row["icao"] for row in load_versioned_registry().values())
    split = number * 3 // 4
    aixm_associated = associated * 3 // 4
    delta_associated = associated - aixm_associated

    def airport(index, count):
        return registry[index % len(registry)] if index < count else "ZZZZ"

    def label(index, location):
        name = f"SYNTHETIC {prefix} {index:06d}"
        if location == "ZZZZ":
            name += " " + hashlib.shake_256(name.encode()).hexdigest(padding // 2)
        return name

    initial = []
    for index in range(split):
        location = airport(index, aixm_associated)
        initial.append(
            member(
                event(
                    f"{prefix}-{index}",
                    location[1:] if location.startswith("K") else location,
                    text=label(index, location),
                ),
                message_id=f"NMS_ID_{prefix}-{index}",
            )
        )
    compressed = gzip.compress(document(initial), compresslevel=1, mtime=0)

    def geojson(index, *, revised=False):
        location = airport(index, delta_associated)
        text = label(index + split, location) + (" REVISION" if revised else "")
        value = feature(
            f"SYNTHETIC-{prefix}-GEO-{index}",
            location,
            text=text,
            updated="2026-11-16T13:04:00Z" if revised else "2026-11-16T12:54:00Z",
        )
        if location != "ZZZZ" and private_padding:
            value["syntheticForeignMember"] = hashlib.shake_256(text.encode()).hexdigest(
                private_padding // 2
            )
        return value

    delta = [geojson(index) for index in range(number - split)]
    revised = [geojson(index, revised=True) for index in range(max(1, len(delta) // 20))]
    return compressed, encode(envelope(delta)), encode(envelope(revised))


def block_network(*_args, **_kwargs):
    raise AssertionError("Network is blocked in the synthetic rehearsal")


def historical_state(args, received):
    initial, overlap, revisions = dataset(
        args.identities, args.associated, args.padding, args.private_feature_padding, "OLD"
    )
    started = received - timedelta(minutes=9)
    overlap_at = received - timedelta(minutes=4)
    sink = InitialCandidateSink(capture_started_utc=stamp(started))
    report = associate_bytes(initial, record_sink=sink)
    candidate = sink.finish()
    del initial, sink
    candidate.update(initial_load_validation=report, capture_completed_utc=stamp(started))
    candidate = reconcile_delta(
        candidate,
        json.loads(overlap),
        requested_since_utc=stamp(replacement.cursor(stamp(started))),
        received_utc=stamp(overlap_at),
        request_started_utc=stamp(overlap_at),
    )
    del overlap
    candidate = promote_baseline(
        candidate,
        gates=dict.fromkeys(sorted(REQUIRED_ACTIVATION_GATES), True),
        accepted_utc=stamp(overlap_at),
    )
    candidate["watermark"] = stamp(replacement.cursor(stamp(overlap_at)))
    candidate = reconcile_delta(
        candidate,
        json.loads(revisions),
        requested_since_utc=candidate["watermark"],
        received_utc=stamp(received),
        request_started_utc=stamp(received),
    )
    return production_state_values(candidate, generated_utc=stamp(received))[0]


def backup_and_verify(store, destination):
    storage = store.storage
    storage.create_attempt(destination)
    manifest = {}
    for source in sorted(store.root.rglob("*")):
        storage.validate_location(source)
        storage.verify_private(source)
        relative = source.relative_to(store.root)
        target = destination / relative
        if source.is_dir():
            storage.create_attempt(target)
        else:
            storage.private_write(target, b"")
            shutil.copyfile(source, target)
            storage.verify_private(target)
            with source.open("rb") as stream:
                manifest[relative] = (
                    source.stat().st_size,
                    hashlib.file_digest(stream, "sha256").hexdigest(),
                )
    replica = Store(destination, account=store.account)
    with replica.review_connect() as db:
        state = replica.load(db)
        if (
            db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]
            or state["attempt_count"] != 48
        ):
            raise ValueError("Synthetic backup integrity or accounting mismatch")
    del state
    for relative, expected in manifest.items():
        target = destination / relative
        with target.open("rb") as stream:
            actual = (target.stat().st_size, hashlib.file_digest(stream, "sha256").hexdigest())
        if actual != expected:
            raise ValueError("Synthetic backup file manifest mismatch")
    return sum(size for size, _ in manifest.values())


def run_synthetic_child(args):
    socket.socket.connect = socket.socket.connect_ex = socket.create_connection = (
        socket.getaddrinfo
    ) = block_network
    phase_metrics = {}
    started = time.perf_counter()
    with sqlite_write_counts() as io:

        @contextmanager
        def phase(name):
            start = time.perf_counter()
            before = io.copy()
            try:
                yield
            finally:
                result = phase_metrics.setdefault(
                    name,
                    {
                        "seconds": 0.0,
                        "sqlite_database_write_bytes": 0,
                        "sqlite_journal_write_bytes": 0,
                        "runs": 0,
                    },
                )
                result["seconds"] += time.perf_counter() - start
                result["sqlite_database_write_bytes"] += io["database"] - before["database"]
                result["sqlite_journal_write_bytes"] += (
                    io["rollback_journal"] - before["rollback_journal"]
                )
                result["runs"] += 1

        def timed(name, function):
            def run(*args, **kwargs):
                with phase(name):
                    return function(*args, **kwargs)

            return run

        old_retrieval = "2026-11-17T00:15:00Z"
        predecessor = encode({"retrieved_utc": old_retrieval, "airports": {}}) + b"\n"
        s = Scenario(args.child, predecessor=predecessor)
        s.ops.delivery = LocalPages(args.child, predecessor=predecessor)
        operations = s.replacement
        with phase("synthetic_fixture_preparation"):
            s.provider.initial, s.provider.delta, revisions = dataset(
                args.identities, args.associated, args.padding, args.private_feature_padding, "NEW"
            )
            s.provider.continuation = True
            # Use an independently generated previous generation at the same scale.
            if args.identities >= 1000:
                prior = historical_state(args, instant(old_retrieval))
                if prior["watermark"] != s.watermark:
                    raise ValueError("Synthetic history watermark mismatch")
                with s.store.connect() as db, s.store.transaction(db):
                    state = s.store.load(db)
                    state.update(prior)
                    s.store.save(db, state)
                del state, prior
            with s.store.connect() as db, s.store.transaction(db):
                state = s.store.load(db)
                at = stamp(s.now - timedelta(days=2))
                db.executemany(
                    "INSERT INTO attempts VALUES (?,'delta',?,?,'IMPORTED',NULL)",
                    [(f"{i:032x}", at, at) for i in range(47)],
                )
                db.executemany(
                    "INSERT INTO calls VALUES (?,?,?)",
                    [(f"{i:032x}", stage, at) for i in range(47) for stage in ("auth", "delta")],
                )
                db.executemany(
                    "INSERT INTO responses VALUES (?,'delta',?,?)",
                    [
                        (f"{i:032x}", at, encode(envelope([feature(f"SYNTHETIC-HISTORY-{i:04d}")])))
                        for i in range(47)
                    ],
                )
                state["attempt_count"] += 47
                state["call_count"] += 94
                state["response_count"] += 47
                s.store.save(db, state)
            requested = args.database_mib * MIB
            db_path = s.store.root / "account.sqlite3"
            if db_path.stat().st_size + MIB < requested:
                with s.store.connect() as db:
                    db.execute("CREATE TABLE benchmark_free_pages (bytes BLOB)")
                    while db_path.stat().st_size + MIB < requested:
                        amount = min(requested - db_path.stat().st_size, 32 * MIB)
                        db.execute(
                            "INSERT INTO benchmark_free_pages VALUES (zeroblob(?))", (amount,)
                        )
                    db.execute("DROP TABLE benchmark_free_pages")
        with s.store.review_connect() as db:
            db_size_before = db_path.stat().st_size
            state_before = db.execute(
                "SELECT length(CAST(document AS BLOB)) FROM state"
            ).fetchone()[0]
            free_pages = (
                db.execute("PRAGMA freelist_count").fetchone()[0]
                * db.execute("PRAGMA page_size").fetchone()[0]
            )
        with phase("synthetic_backup_and_verification"):
            backup_bytes = backup_and_verify(s.store, args.child / "protected-backup")
        with (
            patch.object(
                replacement,
                "associate_evidence",
                timed("initial_load_decoding", replacement.associate_evidence),
            ),
            patch.object(
                replacement,
                "reconcile_delta",
                timed("delta_reconciliation", replacement.reconcile_delta),
            ),
            patch.object(
                replacement,
                "ledger_digest",
                timed("approval_ledger_hashing", replacement.ledger_digest),
            ),
            patch.object(s.store, "save", timed("sqlite_state_save", s.store.save)),
            patch.object(s.store, "reserve", timed("request_bookkeeping", s.store.reserve)),
            patch.object(
                s.store, "call_reserved", timed("request_bookkeeping", s.store.call_reserved)
            ),
            patch.object(s.store, "received", timed("request_bookkeeping", s.store.received)),
            patch.object(s.ops, "_project", timed("publication_generation", s.ops._project)),
        ):
            for step in replacement.PHASES:
                with phase(f"{step}_capture_review"):
                    approval = operations.review_capture(step)["approval_sha256"]
                if step == "catch-up":
                    s.provider.delta = revisions
                with phase(f"{step}_capture_and_request_bookkeeping"):
                    s.capture(step, approval)
                s.now += timedelta(minutes=3)
            with phase("acceptance_review"):
                report, candidate = operations._review_acceptance(s.now)
                identities = set(candidate["catalog"])
                identities.update(
                    record["source_identity"] for record in candidate["unresolved_records"]
                )
                distinct = len(identities)
                if distinct != args.identities or report["catalog_records"] != args.associated:
                    raise ValueError("Synthetic fixture identity count mismatch")
                del candidate, identities
            with phase("sqlite_acceptance_with_revalidation"):
                s.accept(report)
            with phase("publication_review"):
                public = operations.review_publication(2)
            with phase("git_and_exact_public_verification"):
                operations.publish(2, public["approval_sha256"])
        with s.store.review_connect() as db:
            state_after = db.execute("SELECT length(CAST(document AS BLOB)) FROM state").fetchone()[
                0
            ]
        print(
            json.dumps(
                {
                    "outcome": "VERIFIED_SYNTHETIC",
                    "identities": distinct,
                    "c070_associated": report["catalog_records"],
                    "padding_per_non_c070_record": args.padding,
                    "padding_per_c070_geojson_feature": args.private_feature_padding,
                    "provider_calls": len(s.provider.requests),
                    "decoded_candidate_bytes": report["candidate_bytes"],
                    "verified_public_bytes": public["manifest"]["bytes"],
                    "populated_database_bytes": db_size_before,
                    "verified_backup_bytes": backup_bytes,
                    "populated_database_free_page_bytes": free_pages,
                    "serialized_state_before_bytes": state_before,
                    "serialized_state_after_bytes": state_after,
                    "sqlite_database_write_bytes": io["database"],
                    "sqlite_journal_write_bytes": io["rollback_journal"],
                    "seconds": time.perf_counter() - started,
                    "phases": phase_metrics,
                }
            ),
            flush=True,
        )


def file_sizes(root):
    db_bytes = journal_bytes = total = 0
    for path in root.rglob("*"):
        try:
            if not path.is_file():
                continue
            size = path.stat().st_size
        except FileNotFoundError:  # Git can remove its scratch while we sample.
            continue
        total += size
        if path.parent.name == "synthetic-account" and path.name == "account.sqlite3":
            db_bytes += size
        if path.parent.name == "synthetic-account" and path.name == "account.sqlite3-journal":
            journal_bytes += size
    return db_bytes, journal_bytes, total


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--identities", type=int, default=1000)
    parser.add_argument("--associated", type=int, default=120)
    parser.add_argument(
        "--padding", type=int, default=3000, help="ASCII bytes of non-C070 notice padding"
    )
    parser.add_argument("--database-mib", type=int, default=16)
    parser.add_argument("--private-feature-padding", type=int, default=0)
    parser.add_argument("--child", type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if sys.platform != "win32" or not (
        20 <= args.identities <= 107_417
        and 0 < args.associated <= min(args.identities // 2, 12_820)
        and 0 <= args.padding <= 4096
        and args.padding % 2 == 0
        and 0 <= args.private_feature_padding <= 24_000
        and args.private_feature_padding % 2 == 0
        and 0 <= args.database_mib <= 1772
    ):
        parser.error("Use native Windows and an in-range synthetic size")
    if args.child:
        # The parent creates a unique scratch root. The worker never accepts any ledger path.
        if (
            sys.stdin.readline() != "SYNTHETIC ONLY\n"
            or not args.child.is_dir()
            or any(args.child.iterdir())
        ):
            parser.error("Use the benchmark launcher to create a fresh synthetic directory")
        run_synthetic_child(args)
        return
    monitor = Monitor()
    with tempfile.TemporaryDirectory(prefix="spatchin-nms-rehearsal-") as directory:
        root = Path(directory)
        system = monitor.system()
        free = shutil.disk_usage(root).free
        # Admission is deliberately conservative. These are test safety floors,
        # not production requirements inferred from smaller runs.
        estimated_memory = (
            512 * MIB
            + args.identities * (35 * 1024 + 15 * args.padding)
            + 5 * args.associated * args.private_feature_padding
        )
        disk_floor = 3 * GIB + 6 * args.database_mib * MIB
        admission = {
            "system_before": system,
            "disk_free_before": free,
            "admission_commit_floor": estimated_memory + 2 * GIB,
            "admission_available_physical_floor": estimated_memory + GIB,
            "admission_disk_floor": disk_floor,
        }
        print(json.dumps(admission), flush=True)
        if (
            system["commit_headroom"] < admission["admission_commit_floor"]
            or system["physical_available"] < admission["admission_available_physical_floor"]
            or free < disk_floor
        ):
            parser.exit(2, "NOT RUN: synthetic size exceeds the preflight resource margin\n")
        command = [
            sys.executable,
            "-B",
            str(Path(__file__).resolve()),
            *sys.argv[1:],
            "--child",
            str(root),
        ]
        child = subprocess.Popen(command, stdin=subprocess.PIPE, text=True)
        peak = [0] * 8
        low_commit = system["commit_headroom"]
        low_phys = system["physical_available"]
        low_disk = free
        aborted = False
        job_limit = min(system["commit_headroom"] - 2 * GIB, max(2 * GIB, estimated_memory * 2))
        try:
            with monitor.job(child, job_limit) as job:
                child.stdin.write("SYNTHETIC ONLY\n")
                child.stdin.close()
                while child.poll() is None:
                    system = monitor.system()
                    low_commit = min(low_commit, system["commit_headroom"])
                    low_phys = min(low_phys, system["physical_available"])
                    low_disk = min(low_disk, shutil.disk_usage(root).free)
                    peak = [
                        max(a, b)
                        for a, b in zip(peak, (*monitor.tree(job, child.pid), *file_sizes(root)))
                    ]
                    if low_commit < GIB or low_phys < 512 * MIB or low_disk < 2 * GIB:
                        aborted = True
                        break
                    time.sleep(0.1)
                job_commit_peak = monitor.job_peak(job)
        finally:
            if not child.stdin.closed:
                child.stdin.close()
            if child.poll() is None:
                child.kill()
            child.wait(timeout=10)
        fields = (
            "sampled_tree_working_set",
            "sampled_tree_private_commit",
            "windows_root_peak_working_set",
            "windows_root_peak_pagefile_commit",
            "sampled_process_count",
            "peak_database_file_bytes",
            "peak_journal_file_bytes",
            "peak_temporary_tree_bytes",
        )
        print(
            json.dumps(
                {
                    **dict(zip(fields, peak)),
                    "windows_job_peak_private_commit": job_commit_peak,
                    "windows_job_memory_limit": job_limit,
                    "sample_interval_seconds": 0.1,
                    "minimum_commit_headroom": low_commit,
                    "minimum_physical_available": low_phys,
                    "minimum_disk_free": low_disk,
                    "aborted_for_headroom": aborted,
                    "child_exit_code": child.returncode,
                }
            ),
            flush=True,
        )
        sys.exit(3 if aborted else child.returncode)


if __name__ == "__main__":
    main()
