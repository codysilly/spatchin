"""Kill real collector subprocesses and reopen their local WAL databases."""

import queue
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from random import Random

from scripts.atis_stream.collector import Collector
from scripts.atis_stream.ownership import CollectorBusy
from scripts.atis_stream.requests import Ledger
from scripts.atis_stream.simulated import Clock, Provider
from scripts.atis_stream.sse import Event
from scripts.atis_stream.store import Store
from test_atis_stream import AIRPORTS, NOW, event, report

ROOT = Path(__file__).resolve().parents[1]
CHILD = (
    "import runpy,sys; sys.path.insert(0, 'tests'); "
    "runpy.run_path('tests/test_atis_stream_process.py', run_name='__main__')"
)


def wait_for_kill():
    print("ready", flush=True)
    # Wait for the parent to kill this OS process. No Python cleanup runs.
    threading.Event().wait(45)
    raise RuntimeError("The parent did not terminate the child")


def child(path, mode):
    with Store(path, AIRPORTS) as store:
        if mode == "reservation":
            Ledger(store, Random(0)).reserve("stream", NOW)
            wait_for_kill()
        incoming = event(report(1)) if mode == "after-commit" else Event(str(NOW + 1), b"invalid")
        if mode.startswith("before-commit"):
            save_checkpoint = store._save_checkpoint

            def save_and_wait(point):
                save_checkpoint(point)
                wait_for_kill()

            store._save_checkpoint = save_and_wait
            if mode == "before-commit-report":
                incoming = event(report(1))
        store.apply_event(incoming, NOW)
        wait_for_kill()


class ProcessTests(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory(prefix="ATIS process test "))
        self.path = Path(folder, "stream data.sqlite")
        with Store(self.path, AIRPORTS, create=True) as store:
            self.assertEqual(store.db.execute("PRAGMA journal_mode").fetchone(), ("wal",))
            self.assertEqual(store.db.execute("PRAGMA synchronous").fetchone(), (2,))
            provider = Provider(Clock(NOW))
            provider.snapshots.append([report(-1)])
            self.assertEqual(Collector(store, provider, provider.clock).bootstrap(), "ready")

    def kill_owned_process(self, mode):
        with subprocess.Popen(
            [sys.executable, "-B", "-c", CHILD, str(self.path), mode],
            cwd=ROOT,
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
                message = output.get(timeout=15)
                if not message:
                    self.fail(f"Child exited before handshake: {process.stderr.read()}")
                self.assertEqual(message.strip(), "ready")
                with self.assertRaises(CollectorBusy):
                    with Store(self.path, AIRPORTS):
                        self.fail("A second collector acquired the held database lock")
                process.kill()  # TerminateProcess on native Windows, SIGKILL on POSIX.
                self.assertNotEqual(process.wait(timeout=10), 0)
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait(timeout=10)
                reader.join(timeout=2)

    def test_kill_during_report_transaction_rolls_back_report_and_cursor(self):
        self.kill_owned_process("before-commit-report")
        with Store(self.path, AIRPORTS) as store:
            self.assertIsNone(store.checkpoint().high_id)
            self.assertEqual(store.latest(NOW)["KMEM", "arr"]["report"], report(-1))

    def test_kill_during_rejection_transaction_rolls_back_quarantine_and_cursor(self):
        self.kill_owned_process("before-commit-rejection")
        with Store(self.path, AIRPORTS) as store:
            self.assertIsNone(store.checkpoint().high_id)
            self.assertEqual(store.db.execute("SELECT COUNT(*) FROM quarantine").fetchone(), (0,))

    def test_kill_after_commit_preserves_report_cursor_and_releases_process_lock(self):
        self.kill_owned_process("after-commit")
        with Store(self.path, AIRPORTS) as store:
            self.assertEqual(store.checkpoint().high_id, str(NOW + 1))
            self.assertEqual(store.latest(NOW)["KMEM", "arr"]["report"], report(1))
            self.assertEqual(store.apply_event(event(report(1)), NOW), "duplicate")

    def test_kill_after_reservation_keeps_uncertain_attempt_and_cooldown(self):
        self.kill_owned_process("reservation")
        with Store(self.path, AIRPORTS) as store:
            clock = Clock(NOW)
            provider = Provider(clock)
            collector = Collector(store, provider, clock, rng=Random(1))
            self.assertEqual(
                store.db.execute(
                    "SELECT outcome FROM attempts WHERE category = 'initial'"
                ).fetchone(),
                ("uncertain",),
            )
            self.assertEqual(collector.stream_once(), "backoff")
            self.assertEqual(provider.calls, [])
            self.assertIn("interrupted-request", store.checkpoint().uncertainty)
            clock.advance(collector.ledger.not_before() - NOW)
            self.assertEqual(collector.stream_once(), "transport")
            self.assertEqual(collector.ledger.counts(), {"all": 1, "initial": 1, "reconnect": 1})


if __name__ == "__main__":
    if len(sys.argv) == 3:
        child(sys.argv[1], sys.argv[2])
    else:
        unittest.main()
