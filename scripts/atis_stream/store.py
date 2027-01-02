"""Durable ATIS report, checkpoint, and recovery state for the offline collector."""

import hashlib
import json
import sqlite3
from contextlib import ExitStack, contextmanager
from dataclasses import astuple, dataclass, replace
from pathlib import Path

from .ownership import CollectorLock
from .reports import (
    FRESHNESS,
    FUTURE_TOLERANCE,
    MAX_TICKS,
    MINUTE,
    RETENTION,
    REPORT_TYPES,
    airport_catalog,
    cursor_ticks,
    parse_report,
    read_json,
    timestamp_ticks,
)

PHASE_5_SCHEMA = (
    """CREATE TABLE stream_advice (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        retry_ms INTEGER NOT NULL CHECK (retry_ms BETWEEN 0 AND 120000)
    ) STRICT""",
    "INSERT INTO stream_advice VALUES (1, 0)",
    """CREATE TABLE coverage (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        checked_ticks INTEGER NOT NULL CHECK (checked_ticks >= 0),
        stations TEXT NOT NULL, checksum TEXT NOT NULL
    ) STRICT""",
)

DEFAULT_OVERLAP = 10 * MINUTE
APPLICATION_ID = 0x53504154
SCHEMA = (
    """CREATE TABLE checkpoint (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        fingerprint TEXT NOT NULL, state TEXT NOT NULL, uncertainty TEXT NOT NULL,
        candidate INTEGER, window_ticks INTEGER, high_id TEXT, high_ticks INTEGER, disposition TEXT,
        checksum TEXT NOT NULL
    ) STRICT""",
    """CREATE TABLE reports (
        airport TEXT NOT NULL, kind TEXT NOT NULL, ticks INTEGER NOT NULL,
        raw TEXT NOT NULL, content TEXT NOT NULL, received_ticks INTEGER NOT NULL,
        conflicted INTEGER NOT NULL DEFAULT 0 CHECK (conflicted IN (0, 1)),
        PRIMARY KEY (airport, kind)
    ) STRICT""",
    """CREATE TABLE quarantine (
        sequence INTEGER PRIMARY KEY, identity TEXT NOT NULL UNIQUE,
        origin TEXT NOT NULL, event_id TEXT, reason TEXT NOT NULL, sample BLOB NOT NULL
    ) STRICT""",
    """CREATE TABLE attempts (
        sequence INTEGER PRIMARY KEY,
        category TEXT NOT NULL CHECK (category IN ('initial', 'reconnect', 'all', 'stations')),
        reserved_at INTEGER NOT NULL, outcome TEXT
    ) STRICT""",
    """CREATE TABLE request_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        streak INTEGER NOT NULL CHECK (streak BETWEEN 0 AND 6),
        not_before INTEGER NOT NULL CHECK (not_before >= 0),
        stopped INTEGER NOT NULL CHECK (stopped IN (0, 1))
    ) STRICT""",
)


class CheckpointIntegrityError(RuntimeError):
    """Stop collection when a trustworthy checkpoint cannot be established locally."""


@dataclass(frozen=True)
class Checkpoint:
    fingerprint: str
    state: str = "baseline"
    uncertainty: str = "initial-bootstrap"
    candidate: int | None = None
    window_ticks: int | None = None
    high_id: str | None = None
    high_ticks: int | None = None
    disposition: str | None = None


@dataclass(frozen=True)
class Resume:
    cursor: str | None
    uncertainty: str
    state: str


def digest(value):
    return hashlib.sha256(json.dumps(value, separators=(",", ":")).encode("ascii")).hexdigest()


class Store:
    def __init__(
        self, path, airports, *, create=False, overlap=DEFAULT_OVERLAP, quarantine_limit=128
    ):
        self.path = Path(path).resolve()
        catalog = airport_catalog()
        self.airports = frozenset(airports)
        if not self.airports or not self.airports <= set(catalog.values()):
            raise ValueError("Stream filter must be a nonempty subset of the C070 catalog")
        # The stream cursor is exclusive; distinct reports can have the same tick.
        if type(overlap) is not int or not 0 < overlap < RETENTION:
            raise ValueError("Replay overlap must be positive integer ticks below retention")
        if type(quarantine_limit) is not int or not 1 <= quarantine_limit <= 128:
            raise ValueError("Quarantine must retain between 1 and 128 events")
        self.overlap = overlap
        self.quarantine_limit = quarantine_limit
        self.fingerprint = digest([sorted(catalog.items()), sorted(self.airports)])
        self.create = create

    def __enter__(self):
        with ExitStack() as stack:
            stack.enter_context(CollectorLock(self.path))
            if self.create:
                self.path.open("xb").close()
            if self.path.stat().st_nlink != 1:
                raise CheckpointIntegrityError("Collection database must have a single file name")
            try:
                db = self.db = sqlite3.connect(self.path.as_uri() + "?mode=rw", uri=True)
                stack.callback(db.close)
                if not self.create:
                    if db.execute("PRAGMA application_id").fetchone() != (APPLICATION_ID,):
                        raise CheckpointIntegrityError("Unrecognized database")
                    (version,) = db.execute("PRAGMA user_version").fetchone()
                    if version not in (1, 2):
                        raise CheckpointIntegrityError("Unsupported collection schema")
                    if db.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                        raise CheckpointIntegrityError("SQLite integrity check failed")
                    self.checkpoint()
                    if db.execute("SELECT 1 FROM request_state WHERE singleton = 1").fetchone() != (
                        1,
                    ):
                        raise CheckpointIntegrityError("Missing request state")
                if db.execute("PRAGMA journal_mode=WAL").fetchone() != ("wal",):
                    raise CheckpointIntegrityError("SQLite WAL is unavailable")
                db.execute("PRAGMA synchronous=FULL")
                if self.create:
                    with self.transaction():
                        for statement in SCHEMA:
                            db.execute(statement)
                        db.execute(f"PRAGMA application_id={APPLICATION_ID}")
                        db.execute("INSERT INTO request_state VALUES (1, 0, 0, 0)")
                        self._save_checkpoint(Checkpoint(self.fingerprint))
                        self._initialize_phase_5()
                elif version == 1:
                    with self.transaction():
                        self._initialize_phase_5()
                self.retry_delay()
                self.coverage()
            except sqlite3.Error as exc:
                raise CheckpointIntegrityError("Cannot verify or initialize SQLite state") from exc
            self._resources = stack.pop_all()
        return self

    def __exit__(self, *_exc):
        self._resources.close()

    def _initialize_phase_5(self):
        for statement in PHASE_5_SCHEMA:
            self.db.execute(statement)
        self.db.execute("PRAGMA user_version=2")

    def set_retry(self, milliseconds, now):
        with self.transaction():
            self.db.execute(
                "UPDATE stream_advice SET retry_ms = ? WHERE singleton = 1", (milliseconds,)
            )
            self.db.execute(
                "UPDATE request_state SET not_before = MAX(not_before, ?) WHERE singleton = 1",
                (min(MAX_TICKS, now + milliseconds * 10_000),),
            )

    def retry_delay(self):
        row = self.db.execute("SELECT retry_ms FROM stream_advice WHERE singleton = 1").fetchone()
        if row is None:
            raise CheckpointIntegrityError("Missing SSE retry state")
        return row[0] * 10_000

    def save_coverage(self, stations, checked_ticks):
        record = (checked_ticks, json.dumps(sorted(set(stations))))
        with self.transaction():
            self.db.execute(
                "INSERT OR REPLACE INTO coverage VALUES (1, ?, ?, ?)", (*record, digest(record))
            )

    def coverage(self):
        row = self.db.execute("SELECT checked_ticks, stations, checksum FROM coverage").fetchone()
        if row is None:
            return None, frozenset()
        checked, encoded, checksum = row
        if checked > MAX_TICKS or checksum != digest((checked, encoded)):
            raise CheckpointIntegrityError("Inconsistent station coverage")
        return checked, frozenset(json.loads(encoded))

    @contextmanager
    def transaction(self):
        self.db.execute("BEGIN IMMEDIATE")
        try:
            yield
            self.db.commit()
        except BaseException:
            self.db.rollback()
            raise

    def checkpoint(self):
        row = self.db.execute("SELECT * FROM checkpoint WHERE singleton = 1").fetchone()
        if row is None or row[-1] != digest(row[1:-1]):
            raise CheckpointIntegrityError("Missing or inconsistent checkpoint")
        point = Checkpoint(*row[1:-1])
        try:
            if point.state not in {"baseline", "ready", "halted"}:
                raise ValueError("Unrecognized checkpoint state")
            if point.candidate is not None:
                cursor_ticks(str(point.candidate))
            if point.state == "ready" and point.candidate is None:
                raise ValueError("Ready state requires a pre-snapshot cursor candidate")
            if point.high_id is None:
                if point.high_ticks is not None or point.disposition is not None:
                    raise ValueError("Missing high-water event ID")
            elif cursor_ticks(point.high_id) != point.high_ticks or not point.disposition:
                raise ValueError("Missing or inconsistent high-water disposition")
            if point.window_ticks is not None and (
                point.high_ticks is None or not 0 <= point.window_ticks <= point.high_ticks
            ):
                raise ValueError("Replay window disagrees with committed high-water")
        except ValueError as exc:
            raise CheckpointIntegrityError(str(exc)) from exc
        return point

    def _save_checkpoint(self, point):
        fields = astuple(point)
        self.db.execute(
            "INSERT OR REPLACE INTO checkpoint VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (*fields, digest(fields)),
        )

    def require_baseline(self, reason):
        with self.transaction():
            point = self.checkpoint()
            if point.state != "halted":
                self._save_checkpoint(replace(point, state="baseline", uncertainty=reason))

    def halt(self, reason):
        with self.transaction():
            point = self.checkpoint()
            self._save_checkpoint(replace(point, state="halted", uncertainty=reason))

    def resume(self, now):
        point = self.checkpoint()
        if point.state == "halted":
            return Resume(None, point.uncertainty, point.state)
        if point.fingerprint != self.fingerprint:
            self.require_baseline("filter-or-catalog-changed")
            return Resume(None, "filter-or-catalog-changed", "baseline")
        if point.state != "ready":
            return Resume(None, point.uncertainty, point.state)
        anchor = max(point.candidate, point.window_ticks or 0)
        if anchor > now + FUTURE_TOLERANCE:
            self.halt("checkpoint-ahead-of-clock")
            return Resume(None, "checkpoint-ahead-of-clock", "halted")
        cursor = point.candidate - self.overlap
        if point.window_ticks is not None:
            # Even stored IDs may lead receipt by the full skew allowance. Rewind
            # the whole lookback from that lower bound, including its oldest tick.
            event_cursor = point.window_ticks - FUTURE_TOLERANCE - self.overlap - 1
            cursor = max(cursor, event_cursor)
        if now - cursor >= RETENTION:
            self.require_baseline("replay-retention-expired")
            return Resume(None, "replay-retention-expired", "baseline")
        return Resume(str(max(0, cursor)), point.uncertainty, "ready")

    def apply_snapshot(self, payload, candidate, now):
        """Apply one synthetic bulk baseline with the same comparator as SSE."""
        cursor_ticks(str(candidate))
        if not isinstance(payload, list) or not payload or len(payload) > 1024:
            raise ValueError("Invalid synthetic bulk snapshot")
        reports = []
        for item in payload:
            if not isinstance(item, dict):
                raise ValueError("Invalid synthetic bulk record")
            airport = item.get("airport")
            if not isinstance(airport, str) or airport.upper() not in self.airports:
                continue
            ticks = timestamp_ticks(item.get("updatedAt"))
            if ticks > now + FUTURE_TOLERANCE:
                raise ValueError("Future synthetic snapshot timestamp")
            reports.append(parse_report(item, ticks))
        if not reports:
            raise ValueError("Synthetic snapshot contains no usable filtered reports")
        with self.transaction():
            point = self.checkpoint()
            if point.state != "baseline":
                raise CheckpointIntegrityError("Snapshot requires explicit baseline recovery")
            for report in reports:
                self._compare(report, now, origin="snapshot")
            # Preserve the committed high-water within the same filter/catalog.
            if point.fingerprint != self.fingerprint:
                point = Checkpoint(self.fingerprint, uncertainty=point.uncertainty)
            self._save_checkpoint(
                replace(
                    point,
                    state="ready",
                    uncertainty=f"continuity-uncertain/{point.uncertainty}",
                    candidate=candidate,
                    window_ticks=None,
                )
            )

    def apply_event(self, event, now):
        try:
            ticks = cursor_ticks(event.event_id)
            if ticks > now + FUTURE_TOLERANCE:
                raise ValueError("Future stream event ID")
        except ValueError:
            self.halt("ambiguous-event-id")
            return "halted"
        report = None
        reason = "oversized-payload" if event.oversized else "invalid-payload"
        if not event.oversized:
            try:
                item = read_json(event.data)
                source_ticks = (
                    timestamp_ticks(item.get("updatedAt")) if isinstance(item, dict) else None
                )
                if source_ticks is not None and source_ticks != ticks:
                    self.halt("event-id-timestamp-disagreement")
                    return "halted"
                if source_ticks is not None:
                    report = parse_report(item, source_ticks)
            except (ValueError, OverflowError, RecursionError):
                pass
        with self.transaction():
            point = self.checkpoint()
            if point.state != "ready" or point.fingerprint != self.fingerprint:
                raise CheckpointIntegrityError("Stream event without a compatible baseline")
            if report is None or report.airport not in self.airports:
                if report is not None:
                    reason = "outside-filter"
                self._quarantine("stream", event.event_id, reason, event.data)
                disposition = "rejected"
            else:
                disposition = self._compare(report, now, origin="stream", event_id=event.event_id)
            new_point = point
            if point.high_ticks is None or ticks > point.high_ticks:
                new_point = replace(
                    point, high_id=event.event_id, high_ticks=ticks, disposition=disposition
                )
            if point.window_ticks is None or ticks > point.window_ticks:
                self._save_checkpoint(replace(new_point, window_ticks=ticks))
        return disposition

    def _compare(self, report, received, *, origin, event_id=None):
        key = (report.airport, report.kind)
        previous = self.db.execute(
            "SELECT ticks, content FROM reports WHERE airport = ? AND kind = ?", key
        ).fetchone()
        if previous and report.ticks < previous[0]:
            return "stale-replay"
        if previous and report.ticks == previous[0]:
            if report.content == previous[1]:
                return "duplicate"
            self.db.execute("UPDATE reports SET conflicted = 1 WHERE airport = ? AND kind = ?", key)
            self._quarantine(origin, event_id, "equal-time-conflict", report.raw.encode("ascii"))
            return "conflict"
        self.db.execute(
            "INSERT OR REPLACE INTO reports VALUES (?, ?, ?, ?, ?, ?, 0)",
            (*key, report.ticks, report.raw, report.content, received),
        )
        return "stored"

    def _quarantine(self, origin, event_id, reason, data):
        identity = digest([origin, event_id, reason, hashlib.sha256(data).hexdigest()])
        self.db.execute(
            "INSERT OR IGNORE INTO quarantine VALUES (NULL, ?, ?, ?, ?, ?)",
            (identity, origin, event_id, reason, data[:512]),
        )
        self.db.execute(
            "DELETE FROM quarantine WHERE sequence IN "
            "(SELECT sequence FROM quarantine ORDER BY sequence DESC LIMIT -1 OFFSET ?)",
            (self.quarantine_limit,),
        )

    def latest(self, now):
        """Return retained source reports with independent freshness and conflict indicators."""
        return {
            (airport, kind): {
                "report": json.loads(raw),
                "received_ticks": received,
                "stale": any(
                    not -FUTURE_TOLERANCE <= now - stamp <= FRESHNESS for stamp in (ticks, received)
                ),
                "conflicted": bool(conflicted),
            }
            for airport, kind, ticks, raw, received, conflicted in self.db.execute(
                "SELECT airport, kind, ticks, raw, received_ticks, conflicted "
                "FROM reports ORDER BY airport, kind"
            )
            if airport in self.airports
        }
