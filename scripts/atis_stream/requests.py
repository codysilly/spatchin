"""Persistent reservations and transport retry policy for simulated requests."""

from dataclasses import replace
from email.utils import parsedate_to_datetime

from .reports import MAX_TICKS, SECOND, datetime_ticks

LIMITS = {"initial": 1, "reconnect": 5, "all": 5, "stations": 2}
BACKOFF_FLOOR = 5 * SECOND
BACKOFF_CEILING = 120 * SECOND


def retry_after_ticks(header, now):
    if not isinstance(header, str):
        return now
    value = header.strip()
    if value.isascii() and value.isdecimal():
        digits = value.lstrip("0")
        return min(MAX_TICKS, now + int(digits[:20] or "0") * SECOND)
    try:
        stamp = parsedate_to_datetime(value)
        return now if stamp.tzinfo is None else max(now, datetime_ticks(stamp))
    except (ValueError, TypeError, OverflowError):
        return now


class RequestDenied(RuntimeError):
    pass


class Ledger:
    def __init__(self, store, rng):
        self.store = store
        self.rng = rng
        self.db = store.db
        with store.transaction():
            changed = self.db.execute(
                "UPDATE attempts SET outcome = 'uncertain' WHERE outcome IS NULL"
            ).rowcount
            point = store.checkpoint()
            if changed and point.state == "ready":
                store._save_checkpoint(
                    replace(point, uncertainty="continuity-uncertain/interrupted-request")
                )

    def reserve(self, endpoint, now):
        with self.store.transaction():
            point = self.store.checkpoint()
            if point.state == "halted":
                raise RequestDenied("halted")
            streak, not_before, stopped = self._state()
            if stopped:
                raise RequestDenied("trial-stopped")
            if now < not_before:
                raise RequestDenied("backoff")
            counts = self.counts()
            category = endpoint
            if endpoint == "stream":
                category = "reconnect" if counts.get("initial", 0) else "initial"
            if counts.get(category, 0) >= LIMITS[category]:
                raise RequestDenied("request-limit")
            if endpoint == "stream":
                streak += 1
                # Reserve the cooldown too. A crash before any outcome cannot bypass it.
                self.db.execute(
                    "UPDATE request_state SET streak = ?, not_before = ? WHERE singleton = 1",
                    (streak, self._deadline(streak, now)),
                )
            return self.db.execute(
                "INSERT INTO attempts VALUES (NULL, ?, ?, NULL)", (category, now)
            ).lastrowid

    def finish(self, reservation, now, outcome, *, retry_after=None, healthy=False):
        with self.store.transaction():
            changed = self.db.execute(
                "UPDATE attempts SET outcome = ? WHERE sequence = ? AND outcome IS NULL",
                (outcome, reservation),
            ).rowcount
            if changed != 1:
                raise RuntimeError("Request reservation is missing or already finished")
            streak, not_before, stopped = self._state()
            if healthy:
                streak = 1
            if outcome in {"transport", "silence", "frame-timeout"}:
                not_before = max(not_before, self._deadline(max(streak, 1), now))
            not_before = max(not_before, retry_after_ticks(retry_after, now))
            self.db.execute(
                "UPDATE request_state SET streak = ?, not_before = ?, stopped = ? WHERE singleton = 1",
                (streak, not_before, stopped or outcome == "rate-limited"),
            )

    def _deadline(self, streak, now):
        base = min(BACKOFF_CEILING, BACKOFF_FLOOR * 2 ** min(streak - 1, 5))
        delay = min(BACKOFF_CEILING, base + self.rng.randrange(base // 4 + 1))
        return min(MAX_TICKS, now + max(delay, self.store.retry_delay()))

    def _state(self):
        return self.db.execute(
            "SELECT streak, not_before, stopped FROM request_state WHERE singleton = 1"
        ).fetchone()

    def not_before(self):
        return self._state()[1]

    def counts(self):
        return dict(self.db.execute("SELECT category, COUNT(*) FROM attempts GROUP BY category"))
