"""Bounded, incremental SSE framing for the offline ATIS stream."""

from dataclasses import dataclass

MAX_RETRY_MS = 120_000


@dataclass(frozen=True)
class Event:
    event_id: str | None
    data: bytes
    oversized: bool = False


class Decoder:
    """Emit only complete data frames, requiring an explicit ID for ATIS ordering."""

    def __init__(self, max_bytes=64 * 1024, *, on_retry=None):
        if max_bytes < 64:
            raise ValueError("SSE limit must allow a complete cursor line")
        self.max_bytes = max_bytes
        self.on_retry = on_retry
        self.boundary = 0
        self._line = bytearray()
        self._line_overflow = False
        self._skip_lf = False
        self._first_line = True
        self._reset_event()

    @property
    def assembling(self):
        return bool(self._line or self._has_data or self._id is not None or self._bad_id)

    def _reset_event(self):
        self._data = bytearray()
        self._has_data = False
        self._oversized = False
        self._id = None
        self._bad_id = False

    def feed(self, chunk):
        for byte in chunk:
            if self._skip_lf:
                self._skip_lf = False
                if byte == 10:
                    continue
            if byte in (10, 13):
                self._skip_lf = byte == 13
                event = self._finish_line()
                if event is not None:
                    yield event
            elif len(self._line) < self.max_bytes:
                self._line.append(byte)
            else:
                self._line_overflow = True

    def _finish_line(self):
        line = bytes(self._line)
        overflow = self._line_overflow
        self._line.clear()
        self._line_overflow = False
        if self._first_line:
            self._first_line = False
            line = line.removeprefix(b"\xef\xbb\xbf")
        if not line:
            event = None
            if self._has_data:
                event = Event(
                    None if self._bad_id else self._id, bytes(self._data), self._oversized
                )
            self._reset_event()
            self.boundary += 1
            return event
        field, _, value = line.partition(b":")
        value = value.removeprefix(b" ")
        if field == b"data":
            if self._has_data and len(self._data) < self.max_bytes:
                self._data.append(10)
            elif self._has_data:
                self._oversized = True
            remaining = self.max_bytes - len(self._data)
            self._data.extend(value[:remaining])
            self._oversized |= overflow or len(value) > remaining
            self._has_data = True
        elif field == b"id":
            if overflow or len(value) > 19 or not value.isascii() or b"\0" in value:
                self._bad_id = True
            else:
                cursor = value.decode("ascii")
                self._bad_id |= self._id is not None and self._id != cursor
                self._id = cursor
        elif field == b"retry" and not overflow and value.isdigit() and self.on_retry:
            digits = value.lstrip(b"0")
            delay_ms = MAX_RETRY_MS if len(digits) > 6 else int(digits or b"0")
            self.on_retry(min(MAX_RETRY_MS, delay_ms))
        if not self.assembling:
            self.boundary += 1
        return None
