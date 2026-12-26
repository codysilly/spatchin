"""Authenticated local publication and last-good reading of synthetic ATIS generations."""

import gzip
import hashlib
import hmac
import io
import json
import os
import re
import tempfile
import zlib
from functools import lru_cache
from pathlib import Path

from .ownership import CollectorLock
from .reports import (
    FRESHNESS,
    FUTURE_TOLERANCE,
    REPORT_TYPES,
    airport_catalog,
    cursor_ticks,
    parse_report,
    read_json,
    timestamp_ticks,
)

SCHEMA = "spatchin-synthetic-atis/1"
MAX_ASSET = 2 * 1024 * 1024
MAX_HEAD = 4096
HEAD = "head.json"
ASSET_NAME = re.compile(r"[0-9a-f]{64}\.json\.gz")


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("ascii")


@lru_cache(maxsize=1)
def catalog_codes():
    return frozenset(airport_catalog().values())


def snapshot(store, generation, published_ticks):
    checked, covered = store.coverage()
    latest = store.latest(published_ticks)
    stations = {}
    for airport in sorted(store.airports):
        reports = {}
        for kind in sorted(REPORT_TYPES):
            if (airport, kind) in latest:
                record = latest[airport, kind]
                reports[kind] = {
                    "source": record["report"],
                    "receivedTicks": str(record["received_ticks"]),
                    "conflicted": record["conflicted"],
                }
        coverage = (
            "unknown" if checked is None else "configured" if airport in covered else "unconfigured"
        )
        stations[airport] = {"coverage": coverage, "reports": reports}
    return encode(
        {
            "schema": SCHEMA,
            "generation": generation,
            "publishedTicks": str(published_ticks),
            "coverageCheckedTicks": None if checked is None else str(checked),
            "stations": stations,
        }
    )


def validate(body):
    if not isinstance(body, bytes) or not 0 < len(body) <= MAX_ASSET:
        raise ValueError("Invalid synthetic publication size")
    try:
        value = read_json(body)
        if (
            value["schema"] != SCHEMA
            or type(value["generation"]) is not int
            or not 1 <= value["generation"] < 2**53
        ):
            raise ValueError("Invalid synthetic generation")
        published = cursor_ticks(value["publishedTicks"])
        coverage = value["coverageCheckedTicks"]
        if coverage is not None and cursor_ticks(coverage) > published:
            raise ValueError("Synthetic coverage check follows publication")
        stations = value["stations"]
        if not isinstance(stations, dict) or not stations or not stations.keys() <= catalog_codes():
            raise ValueError("Invalid synthetic publication stations")
        for airport, station in stations.items():
            allowed = {"unknown"} if coverage is None else {"configured", "unconfigured"}
            if station["coverage"] not in allowed or not station["reports"].keys() <= REPORT_TYPES:
                raise ValueError("Invalid synthetic publication coverage or types")
            for kind, record in station["reports"].items():
                source = record["source"]
                ticks = timestamp_ticks(source["updatedAt"])
                parsed = parse_report(source, ticks)
                received = cursor_ticks(record["receivedTicks"])
                if (
                    (parsed.airport, parsed.kind) != (airport, kind)
                    or type(record["conflicted"]) is not bool
                    or received > published
                    or ticks > received + FUTURE_TOLERANCE
                ):
                    raise ValueError("Invalid synthetic publication report")
        return value
    except (AttributeError, KeyError, OverflowError, RecursionError, TypeError) as exc:
        raise ValueError("Invalid synthetic publication schema") from exc


def pack(body):
    return gzip.compress(body, mtime=0)


def unpack(asset):
    if not 0 < len(asset) <= MAX_ASSET:
        raise ValueError("Invalid compressed generation size")
    try:
        with gzip.GzipFile(fileobj=io.BytesIO(asset)) as stream:
            return stream.read(MAX_ASSET + 1)
    except (OSError, EOFError, zlib.error) as exc:
        raise ValueError("Invalid compressed generation") from exc


def asset_name(body):
    # Browsers transparently decode Content-Encoding before they can hash the body.
    return hashlib.sha256(body).hexdigest() + ".json.gz"


def verify(head, asset):
    body = unpack(asset)
    if head["asset"] != asset_name(body) or head["bytes"] != len(body):
        raise ValueError("Static generation digest or size mismatch")
    value = validate(body)
    if any(head[key] != value[key] for key in ("schema", "generation", "publishedTicks")):
        raise ValueError("Static head disagrees with its generation")
    return value


def read_head(raw):
    if not isinstance(raw, bytes) or not 0 < len(raw) <= MAX_HEAD:
        raise ValueError("Invalid static head size")
    try:
        head = read_json(raw)
        if (
            head["schema"] != SCHEMA
            or type(head["generation"]) is not int
            or not 1 <= head["generation"] < 2**53
            or ASSET_NAME.fullmatch(head["asset"]) is None
            or type(head["bytes"]) is not int
            or not 0 < head["bytes"] <= MAX_ASSET
        ):
            raise ValueError("Invalid static head")
        cursor_ticks(head["publishedTicks"])
        return head
    except (KeyError, RecursionError, TypeError) as exc:
        raise ValueError("Invalid static head schema") from exc


def write_atomic(path, data):
    fd, staged = tempfile.mkstemp(dir=path.parent, prefix=".stage-")
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(staged, path)
        if os.name != "nt":
            directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
    finally:
        Path(staged).unlink(missing_ok=True)


def authenticate(key, body):
    return hmac.digest(key, b"spatchin-synthetic-atis/1\0" + body, "sha256")


def read_bounded(path, maximum):
    with path.open("rb") as stream:
        data = stream.read(maximum + 1)
    if len(data) > maximum:
        raise ValueError("Synthetic static file exceeds its size bound")
    return data


class Publication:
    def __init__(self, folder, key):
        if not isinstance(key, bytes) or len(key) < 32:
            raise ValueError("Expected an ephemeral synthetic publication key")
        self.folder = Path(folder).resolve(strict=True)
        self._key = key

    def install(self, body, signature):
        if (
            not isinstance(body, bytes)
            or not 0 < len(body) <= MAX_ASSET
            or not isinstance(signature, bytes)
            or not hmac.compare_digest(authenticate(self._key, body), signature)
        ):
            raise PermissionError("Synthetic publication authentication failed")
        value = validate(body)
        asset = pack(body)
        head = {key: value[key] for key in ("schema", "generation", "publishedTicks")}
        head.update(asset=asset_name(body), bytes=len(body))
        target = self.folder / HEAD
        with CollectorLock(target, suffix=".publisher.lock"):
            try:
                raw = read_bounded(target, MAX_HEAD)
            except FileNotFoundError:
                raw = None
            if raw is not None:
                old = read_head(raw)
                verify(old, read_bounded(self.folder / old["asset"], MAX_ASSET))
                if head == old:
                    return head  # An uncertain acknowledgement may be retried.
                if head["generation"] <= old["generation"] or cursor_ticks(
                    head["publishedTicks"]
                ) < cursor_ticks(old["publishedTicks"]):
                    raise ValueError("Synthetic publication replay or time regression")
            payload = self.folder / head["asset"]
            if payload.is_file():
                verify(head, read_bounded(payload, MAX_ASSET))
            else:
                write_atomic(payload, asset)
            write_atomic(target, encode(head))
        return head


def retained_reports(value, previous):
    # A station omitted by the current filter is no longer in this reader's scope.
    result = {}
    for airport, station in value["stations"].items():
        reports = station["reports"].copy()
        for kind, old in previous.get(airport, {}).items():
            new = reports.get(kind)
            if new is None:
                # Schema 1 has no report tombstones. Coverage and expiry are separate.
                reports[kind] = old
                continue
            before = timestamp_ticks(old["source"]["updatedAt"])
            after = timestamp_ticks(new["source"]["updatedAt"])
            if after < before:
                reports[kind] = old
            elif after == before:
                conflict = (
                    old["conflicted"]
                    or new["conflicted"]
                    or parse_report(old["source"], before).content
                    != parse_report(new["source"], after).content
                )
                reports[kind] = {**old, "conflicted": conflict}
        result[airport] = reports
    return result


def retained_coverage(value, previous):
    raw = value["coverageCheckedTicks"]
    if raw is None:
        return {}  # Explicit unknown resets the in-scope coverage history, not reports.
    checked = cursor_ticks(raw)
    result = {}
    for airport, station in value["stations"].items():
        prior = previous.get(airport)
        if prior is not None and checked < prior[0]:
            result[airport] = prior
        else:
            result[airport] = (checked, station["coverage"])
    return result  # Out-of-scope stations leave no watermark.


class LastGood:
    def __init__(self):
        self.head = None
        self.value = None
        self._reports = {}
        self._coverage = {}
        self.error = None

    def update(self, raw_head, fetch_asset):
        try:
            head = read_head(raw_head)
            if head == self.head:
                self.error = None
                return True
            if self.head is not None and (
                head["generation"] <= self.head["generation"]
                or cursor_ticks(head["publishedTicks"]) < cursor_ticks(self.head["publishedTicks"])
            ):
                raise ValueError("Rejected regressed or conflicting static head")
            value = verify(head, fetch_asset(head["asset"]))
            reports = retained_reports(value, self._reports)
            coverage = retained_coverage(value, self._coverage)
        except (ValueError, OSError, KeyError) as exc:
            self.error = str(exc)
            return False
        self.head, self.value, self.error = head, value, None
        self._reports, self._coverage = reports, coverage
        return True

    def station(self, airport, now):
        station = self.value["stations"].get(airport) if self.value else None
        if station is None:
            return {"coverage": "unknown", "state": "unknown", "reports": {}}
        reports = {}
        for kind, record in self._reports[airport].items():
            stamps = (
                timestamp_ticks(record["source"]["updatedAt"]),
                cursor_ticks(record["receivedTicks"]),
            )
            stale = any(not -FUTURE_TOLERANCE <= now - stamp <= FRESHNESS for stamp in stamps)
            reports[kind] = {**record, "stale": stale}
        check = self._coverage.get(airport)
        coverage = check[1] if check is not None else "unknown"
        state = "available" if reports else "missing" if coverage == "configured" else coverage
        return {"coverage": coverage, "state": state, "reports": reports}
