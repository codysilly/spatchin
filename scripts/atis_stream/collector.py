"""Offline orchestration of explicitly requested bulk recovery and bounded SSE retry."""

import re
import sqlite3
from random import Random

from .reports import RETENTION, SECOND, timestamp_ticks
from .requests import Ledger, RequestDenied
from .sse import Decoder
from .store import CheckpointIntegrityError

SILENCE = 45 * SECOND
FRAME_LIMIT = 30 * SECOND
RETRYABLE_STATUS = frozenset((408, 500, 502, 503, 504))


class ResponseError(Exception):
    def __init__(self, status, *, retry_after=None, invalid_cursor=False):
        super().__init__(f"Simulated HTTP status {status}")
        self.status = status
        self.retry_after = retry_after
        self.invalid_cursor = invalid_cursor


class Cancelled(Exception):
    """The synthetic operator requested a graceful stop."""


class Collector:
    """Drive an injected synthetic provider."""

    def __init__(
        self,
        store,
        provider,
        clock,
        *,
        silence=SILENCE,
        frame_limit=FRAME_LIMIT,
        rng=None,
        on_stored=None,
    ):
        if any(type(limit) is not int or limit <= 0 for limit in (silence, frame_limit)):
            raise ValueError("Silence and frame limits must be positive integer ticks")
        self.store = store
        self.provider = provider
        self.clock = clock
        self.silence = silence
        self.frame_limit = frame_limit
        self.on_stored = on_stored
        self.ledger = Ledger(store, rng if rng is not None else Random())
        self.stopped = False

    def _now(self):
        return self.clock.now

    def _fail_storage(self):
        self.stopped = True
        try:
            self.store.halt("ambiguous-checkpoint-or-storage")
        except (sqlite3.Error, CheckpointIntegrityError):
            # A failed/corrupt database may prevent recording the halt locally.
            pass
        return "halted"

    def bootstrap(self, *, reconcile=False):
        """Run one explicitly requested /all reconciliation using the pre-request cursor."""
        if self.stopped:
            return "halted"
        try:
            candidate = self._now()
            plan = self.store.resume(candidate)
            if plan.state != "baseline" and not (plan.state == "ready" and reconcile):
                return plan.state
            reservation = self.ledger.reserve("all", candidate)
            if plan.state == "ready":
                # A denied optional refresh must not invalidate a usable stream cursor.
                self.store.require_baseline("explicit-reconciliation")
            try:
                payload = self.provider.snapshot()
                now = self._now()
                if not 0 <= now - candidate < RETENTION - self.store.overlap:
                    raise ValueError("Snapshot exceeded the safe replay window")
                self.store.apply_snapshot(payload, candidate, now)
            except Cancelled:
                self.ledger.finish(reservation, self._now(), "cancelled")
                return "cancelled"
            except (ResponseError, OSError, ValueError, OverflowError) as exc:
                self.store.require_baseline("failed-initialization")
                outcome, retry_after = self._request_error(exc)
                self.ledger.finish(reservation, self._now(), outcome, retry_after=retry_after)
                return outcome
            self.ledger.finish(reservation, self._now(), "ok")
            return "ready"
        except RequestDenied as exc:
            return str(exc)
        except (sqlite3.Error, CheckpointIntegrityError):
            return self._fail_storage()

    def check_stations(self):
        """Use an explicit, separately budgeted simulated /stations request."""
        if self.stopped:
            return "halted"
        try:
            reservation = self.ledger.reserve("stations", self._now())
            try:
                stations = self.provider.stations()
                if (
                    not isinstance(stations, (list, tuple))
                    or len(stations) > 4096
                    or any(
                        not isinstance(code, str) or re.fullmatch(r"[A-Z0-9]{4}", code) is None
                        for code in stations
                    )
                ):
                    raise ValueError("Invalid synthetic station list")
                self.store.save_coverage(stations, self._now())
            except Cancelled:
                self.ledger.finish(reservation, self._now(), "cancelled")
                return "cancelled"
            except ValueError:
                self.ledger.finish(reservation, self._now(), "invalid-stations")
                return "invalid-stations"
            except (ResponseError, OSError) as exc:
                outcome, retry_after = self._request_error(exc)
                self.ledger.finish(reservation, self._now(), outcome, retry_after=retry_after)
                return outcome
            self.ledger.finish(reservation, self._now(), "ok")
            return self.store.airports.intersection(stations)
        except RequestDenied as exc:
            return str(exc)
        except (sqlite3.Error, CheckpointIntegrityError):
            return self._fail_storage()

    @staticmethod
    def _request_error(exc):
        if isinstance(exc, ResponseError):
            if exc.status == 429:
                return "rate-limited", exc.retry_after
            if exc.status in RETRYABLE_STATUS:
                return "transport", exc.retry_after
            return "response-error", None
        return ("transport" if isinstance(exc, OSError) else "invalid-snapshot"), None

    def stream_once(self, *, until=None):
        if self.stopped:
            return "halted"
        try:
            now = self._now()
            if until is not None and now >= until:
                return "deadline"
            plan = self.store.resume(now)
            if plan.state != "ready":
                return plan.state
            reservation = self.ledger.reserve("stream", now)
            started = self._now()
            retry_after = None
            healthy = False
            frame_deadline = None
            try:
                connect_timeout = self.silence if until is None else min(self.silence, until - now)
                with self.provider.connect(
                    plan.cursor, self.store.airports, timeout=connect_timeout
                ) as transport:
                    decoder = Decoder(on_retry=lambda ms: self.store.set_retry(ms, self._now()))
                    while True:
                        now = self._now()
                        if until is not None and now >= until:
                            outcome = "deadline"
                            break
                        if frame_deadline is not None and now >= frame_deadline:
                            outcome = "frame-timeout"
                            break
                        deadlines = (until, frame_deadline, now + self.silence)
                        timeout = min(limit for limit in deadlines if limit is not None) - now
                        chunk = transport.read(timeout)
                        now = self._now()
                        if until is not None and now >= until:
                            outcome = "deadline"
                            break
                        if frame_deadline is not None and now >= frame_deadline:
                            outcome = "frame-timeout"
                            break
                        if not chunk:
                            outcome = "transport"
                            break
                        healthy |= self._now() - started >= self.silence
                        boundary = decoder.boundary
                        for event in decoder.feed(chunk):
                            disposition = self.store.apply_event(event, self._now())
                            if disposition == "halted":
                                break
                            if disposition == "stored" and self.on_stored:
                                self.on_stored(event)
                        else:
                            if not decoder.assembling:
                                frame_deadline = None
                            elif frame_deadline is None or decoder.boundary != boundary:
                                frame_deadline = self._now() + self.frame_limit
                            continue
                        outcome = "halted"
                        break
            except Cancelled:
                outcome = "cancelled"
            except TimeoutError:
                now = self._now()
                if until is not None and now >= until:
                    outcome = "deadline"
                elif frame_deadline is not None and now >= frame_deadline:
                    outcome = "frame-timeout"
                else:
                    outcome = "silence"
            except (ResponseError, OSError) as exc:
                outcome, retry_after = self._request_error(exc)
                if isinstance(exc, ResponseError) and exc.invalid_cursor and exc.status != 429:
                    self.store.require_baseline("provider-rejected-cursor")
                    outcome = "baseline"
                elif outcome == "response-error":
                    self.store.halt("permanent-stream-response")
                    outcome = "halted"
            self.ledger.finish(
                reservation, self._now(), outcome, retry_after=retry_after, healthy=healthy
            )
            return outcome
        except RequestDenied as exc:
            return str(exc)
        except (sqlite3.Error, CheckpointIntegrityError):
            return self._fail_storage()

    def run(self, *, until):
        """Retry transport outcomes only, using the simulated clock and stored deadline."""
        while self._now() < until:
            outcome = self.stream_once(until=until)
            if outcome not in {"transport", "silence", "frame-timeout", "backoff"}:
                return outcome
            retry_at = self.ledger.not_before()
            if retry_at >= until:
                return "backoff"
            try:
                self.clock.advance(max(0, retry_at - self._now()))
            except Cancelled:
                return "cancelled"
        return "deadline"
