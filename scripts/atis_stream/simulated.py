"""Local deterministic ATIS provider with a synthetic publication trace."""

import json
from collections import deque
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import dataclass

from .collector import ResponseError
from .reports import RETENTION, cursor_ticks, timestamp_ticks


class Clock:
    def __init__(self, now):
        self.now = now

    def advance(self, ticks):
        if ticks < 0:
            raise ValueError("Simulated time cannot move backwards")
        self.now += ticks


def encode_event(report):
    event_id = str(timestamp_ticks(report["updatedAt"]))
    return (
        f"id: {event_id}\r\ndata: ".encode("ascii")
        + json.dumps(report).encode("ascii")
        + b"\r\n\r\n"
    )


@dataclass(frozen=True)
class Publication:
    available_at: int
    report: dict


class Connection:
    def __init__(self, clock, packets):
        self.clock = clock
        self.packets = iter(packets)

    def read(self, silence):
        delay, data = next(self.packets, (0, b""))
        self.clock.advance(min(delay, silence))
        if delay >= silence:
            raise TimeoutError("Simulated SSE transport silence")
        if isinstance(data, Exception):
            raise data
        return data


class Provider:
    def __init__(self, clock, *, trace=(), stations=(), snapshot_delay=0):
        self.clock = clock
        self.trace = tuple(sorted(trace, key=lambda record: record.available_at))
        self.station_codes = tuple(stations)
        self.snapshot_delay = snapshot_delay
        self.streams = deque()
        self.snapshots = deque()
        self.station_responses = deque()
        self.calls = []
        self.open_streams = 0

    def snapshot(self):
        self.calls.append(("all", self.clock.now))
        # Freeze the response before advancing through the synthetic response delay.
        response = self.snapshots.popleft() if self.snapshots else self.latest_published()
        self.clock.advance(self.snapshot_delay)
        if isinstance(response, Exception):
            raise response
        return deepcopy(response)

    def latest_published(self):
        groups = {}
        for item in self.trace:
            if item.available_at <= self.clock.now:
                report = item.report
                groups.setdefault((report["airport"], report["type"]), []).append(report)
        result = []
        for reports in groups.values():
            newest = max(timestamp_ticks(report["updatedAt"]) for report in reports)
            result.extend(
                report for report in reports if timestamp_ticks(report["updatedAt"]) == newest
            )
        return result

    def stations(self):
        self.calls.append(("stations", self.clock.now))
        response = (
            self.station_responses.popleft() if self.station_responses else self.station_codes
        )
        if isinstance(response, Exception):
            raise response
        return response

    @contextmanager
    def connect(self, cursor, airports, *, timeout=None):
        self.calls.append(("stream", self.clock.now, cursor, tuple(sorted(airports))))
        if self.open_streams:
            raise RuntimeError("Only one simulated stream is allowed")
        if self.streams:
            packets = self.streams.popleft()
            if isinstance(packets, Exception):
                raise packets
        else:
            ticks = cursor_ticks(cursor)
            if self.clock.now - ticks >= RETENTION:
                raise ResponseError(400, invalid_cursor=True)
            packets = [
                (0, encode_event(item.report))
                for item in self.trace
                if self.clock.now - RETENTION < item.available_at <= self.clock.now
                and item.report["airport"] in airports
                and timestamp_ticks(item.report["updatedAt"]) > ticks
            ]
        self.open_streams += 1
        try:
            yield Connection(self.clock, packets)
        finally:
            self.open_streams -= 1
