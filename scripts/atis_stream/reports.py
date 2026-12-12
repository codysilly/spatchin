"""Exact UTC ordering and lossless source fields shared by replay and snapshots."""

import datetime as dt
import json
import re
from dataclasses import dataclass

from scripts.c070_station_registry import load_c070_stations

SECOND = 10_000_000
MINUTE = 60 * SECOND
RETENTION = 24 * 60 * MINUTE
MAX_TICKS = 3_155_378_975_999_999_999
FRESHNESS = 45 * MINUTE
FUTURE_TOLERANCE = 5 * MINUTE
REPORT_TYPES = frozenset(("combined", "arr", "dep"))
SOURCE_FIELDS = ("airport", "type", "code", "datis", "time", "updatedAt")
TIMESTAMP = re.compile(
    r"([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})"
    r"(?:\.([0-9]{1,7}))?(Z|[+-][0-9]{2}:[0-9]{2})"
)


def datetime_ticks(stamp):
    utc = stamp.astimezone(dt.timezone.utc)
    seconds = (utc.toordinal() - 1) * 86_400 + utc.hour * 3600 + utc.minute * 60 + utc.second
    return seconds * SECOND + utc.microsecond * 10


def timestamp_ticks(value):
    match = TIMESTAMP.fullmatch(value) if isinstance(value, str) else None
    if match is None:
        raise ValueError("Expected an exact timezone-qualified ATIS timestamp")
    base, fraction, zone = match.groups()
    if zone != "Z" and (int(zone[1:3]) > 23 or int(zone[4:]) > 59):
        raise ValueError("Invalid UTC offset")
    return datetime_ticks(dt.datetime.fromisoformat(base + zone)) + int(
        (fraction or "").ljust(7, "0")
    )


def cursor_ticks(value):
    if not isinstance(value, str) or re.fullmatch(r"0|[1-9][0-9]{0,18}", value) is None:
        raise ValueError("Expected a canonical .NET tick event ID string")
    ticks = int(value)
    if ticks > MAX_TICKS:
        raise ValueError("Event ID outside .NET tick range")
    return ticks


def json_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("Duplicate JSON field")
    return obj


def read_json(data):
    return json.loads(data.decode("utf-8"), object_pairs_hook=json_object)


def airport_catalog():
    return load_c070_stations()


@dataclass(frozen=True)
class Report:
    airport: str
    kind: str
    ticks: int
    raw: str
    content: str


def parse_report(item, ticks):
    if not isinstance(item, dict):
        raise ValueError("ATIS report must be an object")
    airport, kind, datis = (item.get(key) for key in ("airport", "type", "datis"))
    if not isinstance(airport, str) or re.fullmatch(r"[A-Za-z0-9]{4}", airport) is None:
        raise ValueError("Invalid ATIS airport")
    if not isinstance(kind, str) or kind not in REPORT_TYPES:
        raise ValueError("Invalid ATIS report type")
    if not isinstance(datis, str) or not datis.strip():
        raise ValueError("Missing ATIS report text")
    if any(
        item.get(key) is not None and not isinstance(item[key], str) for key in ("code", "time")
    ):
        raise ValueError("Invalid ATIS code or time field")
    raw = json.dumps({key: item.get(key) for key in SOURCE_FIELDS})
    content = json.dumps([item.get("code"), datis, item.get("time")])
    return Report(airport.upper(), kind, ticks, raw, content)
