"""Guarded production-state NOTAM engine with an offline injected-input mode.

There is deliberately no HTTP client, credential lookup, retry loop, scheduler,
or public writer here.  Authorized acquisition uses the existing account-bound
Store reservation/response ledger and passes decoded inputs into this engine.
Tests and validation use synthetic inputs and isolated stores.
"""

from __future__ import annotations

from functools import lru_cache
import hashlib
import json

from capture_global_delta import MAX_RESPONSE_BYTES
from import_nms_history import HistoryImportError, strict_json
from nms_baseline_candidate import (
    CandidateError,
    accept_production_candidate,
    build_initial_candidate,
    promote_baseline,
    reconcile_delta,
)
from nms_candidate_storage import MAX_DELTA_CANDIDATE_BYTES, decode_candidate
from nms_indexed_candidate import IndexedCandidate, is_indexed
from nms_publication import PublicationError
from nms_refresh import payload_features
from nms_refresh_contract import (
    RefreshError,
    Request,
    auth_request,
    content_request,
    delta_request,
    initial_request,
    instant,
    resource_exhausted,
    stamp,
)


_CANDIDATE_FAILURES = {
    "CONFLICTING_UPDATE": "CONFLICT",
    "IDENTITY_CONFLICT": "CONFLICT",
    "INVALID_CANDIDATE": "INVALID_CANDIDATE",
    "INVALID_RECORD": "INVALID_CANDIDATE",
    "STORE_STATE_INVALID": "INVALID_CANDIDATE",
    "RECORD_LIMIT": "CANDIDATE_SIZE_LIMIT",
    "OUTPUT_LIMIT": "CANDIDATE_SIZE_LIMIT",
    "CANDIDATE_SERIALIZATION_FAILED": "CANDIDATE_SERIALIZATION_FAILED",
    "DELTA_GAP": "DELTA_GAP",
    "BASELINE_CUTOVER_REQUIRED": "BASELINE_CUTOVER_REQUIRED",
    "VALIDATION_REQUIRED": "BASELINE_CUTOVER_REQUIRED",
}


def _failure_code(error):
    if isinstance(error, RefreshError):
        return str(error)
    if isinstance(error, CandidateError):
        return _CANDIDATE_FAILURES.get(str(error), "INTERNAL_ERROR")
    if resource_exhausted(error):
        return "RESOURCE_EXHAUSTED"
    return "INTERNAL_ERROR"


def accepted_candidate(state, db=None, *, view="summary"):
    return accepted_candidate_with_capacity(state, db, view=view)[0]


def accepted_candidate_with_capacity(state, db=None, *, view="summary"):
    if is_indexed(state):
        if db is None:
            raise CandidateError("STORE_STATE_INVALID")
        candidate = IndexedCandidate(db, state)
        result = candidate.projection() if view == "publication" else candidate.summary()
        return result, candidate.capacity
    candidate, capacity = decode_candidate(state.get("production_candidate_b64"))
    compact = capacity["representation"] == "compact-v1"
    if (
        not isinstance(candidate, dict)
        or state.get("baseline") is not True
        or candidate.get("baseline_established") is not True
        or state.get("watermark") != candidate.get("watermark")
        or not isinstance(candidate.get("catalog"), dict)
        or state.get("catalog") != ({} if compact else candidate.get("catalog"))
        or not isinstance(candidate.get("revision_quarantine", {}), dict)
        or candidate["catalog"].keys() & candidate.get("revision_quarantine", {}).keys()
    ):
        raise CandidateError("STORE_STATE_INVALID")
    return candidate, capacity


def prepare_delta(db, state, prior, payload, **options):
    if is_indexed(state):
        options.pop("max_bytes", None)  # Indexed writes retain the recurring limit.
        delta = IndexedCandidate(db, state).delta(payload, **options)
        return delta.projection, delta
    return reconcile_delta(prior, payload, compact=True, **options), None


def delta_provenance(db, body, received):
    """Bind quarantined originals to their exact retained response bytes."""
    current_sha = hashlib.sha256(body).hexdigest()

    @lru_cache(maxsize=1)
    def response(attempt, expected):
        row = db.execute(
            "SELECT body FROM responses WHERE attempt=? AND stage='delta'"
            " AND typeof(body)='blob' AND length(body) BETWEEN 1 AND ?",
            (attempt, MAX_RESPONSE_BYTES),
        ).fetchone()
        if row is None:
            raise CandidateError("CONFLICTING_UPDATE")
        (raw,) = row
        digest = hashlib.sha256(raw).hexdigest()
        if expected is not None and digest != expected:
            raise CandidateError("CONFLICTING_UPDATE")
        return digest, payload_features(strict_json(raw))

    @lru_cache(maxsize=1)
    def locations(at):
        direct = {
            attempt: None
            for (attempt,) in db.execute(
                "SELECT attempt FROM responses WHERE stage='delta' AND at=?", (at,)
            )
        }
        # Replacement deltas use the capture receipt's completion time. Cache
        # their locations rather than holding parsed originals from earlier cycles.
        for attempt, receipt_body in db.execute(
            "SELECT attempt,body FROM responses WHERE stage='delta-probe-receipt'"
        ):
            receipt = strict_json(receipt_body)
            if receipt.get("capture_completed_utc") == at:
                digest = receipt.get("sha256")
                if not isinstance(digest, str):
                    raise CandidateError("CONFLICTING_UPDATE")
                direct[attempt] = digest
        return direct

    def resolve(record):
        at = record["received_utc"]
        if at == received:
            return current_sha
        matches = set()
        for attempt, expected in locations(at).items():
            digest, features = response(attempt, expected)
            if record["original_feature"] in features:
                matches.add(digest)
            del features
        return next(iter(matches)) if len(matches) == 1 else None

    return resolve


def execute_offline_cycle(
    store,
    *,
    mode,
    now,
    initial_records=None,
    initial_body=None,
    capture_started_utc=None,
    activation_gates=None,
    delta_payload=None,
    delta_started_utc=None,
    before_accept=None,
):
    """Execute one complete synthetic/input-injected acceptance cycle.

    Offline mode intentionally creates no provider request reservation.  It is
    for deterministic validation and recovery exercises only; a live adapter
    must reserve/account network I/O through ``Store`` before invoking the same
    decode/reconcile/accept functions.
    """
    accepted_utc = stamp(now)
    indexed_delta = None
    if mode == "baseline":
        if capture_started_utc is None or (initial_records is None) == (initial_body is None):
            raise CandidateError("INVALID_CANDIDATE")
        if initial_body is not None:
            from nms_initial_decoder import decode_initial_candidate

            candidate = decode_initial_candidate(
                initial_body,
                "initial-aixm-soap",
                capture_started_utc=capture_started_utc,
            )
        else:
            candidate = build_initial_candidate(
                initial_records, capture_started_utc=capture_started_utc
            )
        candidate = promote_baseline(candidate, gates=activation_gates, accepted_utc=accepted_utc)
    elif mode == "delta":
        if delta_payload is None:
            raise CandidateError("INVALID_CANDIDATE")
        with store.review_connect() as db:
            state = store.load(db)
            failure = None
            try:
                prior = accepted_candidate(state, db)
                candidate, indexed_delta = prepare_delta(
                    db,
                    state,
                    prior,
                    delta_payload,
                    requested_since_utc=prior["watermark"],
                    received_utc=accepted_utc,
                    request_started_utc=delta_started_utc or accepted_utc,
                    max_bytes=MAX_DELTA_CANDIDATE_BYTES,
                )
                result = accept_production_candidate(
                    store,
                    candidate,
                    generated_utc=accepted_utc,
                    before_accept=before_accept,
                    indexed_delta=indexed_delta,
                )
            except CandidateError as error:
                failure = error
        if failure is not None:
            raise failure
    else:
        raise CandidateError("INVALID_CANDIDATE")
    if mode == "baseline":
        result = accept_production_candidate(
            store,
            candidate,
            generated_utc=accepted_utc,
            before_accept=before_accept,
        )
    result["mode"] = mode
    result["transport_invoked"] = False
    result["live_network_authorized"] = False
    return result


def collect_engine(
    store,
    *,
    mode,
    credentials,
    transport,
    clock,
    activation_gates=None,
    before_accept=None,
    max_bytes=64 * 1024 * 1024,
    validate_reservation=None,
    validate_candidate=None,
    preserve_non_c070_conflicts=False,
    isolate_revision_conflicts=False,
    progress=lambda _message: None,
):
    """Run one ledger-accounted acquisition with injected, single-call transport.

    No retry, environment read, scheduler, or public write is present. The caller
    supplies the existing guarded HTTP adapter only for a separately authorized
    live run; tests supply a synthetic transport.
    """
    if mode not in ("baseline", "delta") or not callable(transport) or max_bytes < 1:
        raise RefreshError("INVALID_REQUEST")
    auth = auth_request(credentials)
    attempt = None
    with store.connect() as db:
        try:

            def check_reservation(db, state, now):
                nonlocal prior, prior_state
                approval = validate_reservation(db, state, now) if validate_reservation else None
                if mode == "delta":
                    try:
                        prior = accepted_candidate(state, db)
                        prior_state = state
                    except CandidateError:
                        raise RefreshError("BASELINE_REQUIRED") from None
                return approval

            prior = None
            prior_state = None
            indexed_delta = None
            response_sha256 = None
            attempt, reserved_state = store.reserve(
                db,
                "bulk" if mode == "baseline" else "delta",
                clock(),
                validate_state=check_reservation,
                production=validate_reservation is not None,
            )
            del reserved_state
            progress("Request reservation committed.")
            received_at = started = None

            def send(request, token=None):
                nonlocal received_at, started
                at = clock()
                if request.stage == "delta":
                    # The wire window and the cursor use the reserved data-call time.
                    request = delta_request(prior["watermark"], at)
                    started = at
                store.call_reserved(db, attempt, request.stage, at)
                headers = dict(request.headers)
                if token is not None:
                    headers["Authorization"] = "Bearer " + token
                prepared = Request(
                    request.stage, request.url, headers, request.body, request.method
                )
                before_io = clock()
                if before_io < at:
                    raise RefreshError("CLOCK_ROLLBACK")
                if request.stage == "delta":
                    delta_request(prior["watermark"], before_io)
                try:
                    status, _response_headers, body = transport(
                        prepared, 65536 if request.stage == "auth" else max_bytes
                    )
                except Exception as error:
                    if resource_exhausted(error):
                        raise RefreshError("RESOURCE_EXHAUSTED") from None
                    raise RefreshError("TRANSPORT_FAILED") from None
                if not isinstance(body, bytes) or len(body) > (
                    65536 if request.stage == "auth" else max_bytes
                ):
                    raise RefreshError("RESPONSE_TOO_LARGE")
                if status != 200:
                    raise RefreshError("AUTH_FAILED" if request.stage == "auth" else "HTTP_FAILED")
                if request.stage != "auth":
                    received_at = clock()
                    store.received(db, attempt, request.stage, body, received_at)
                return body

            try:
                token = strict_json(send(auth))["access_token"]
                if (
                    not isinstance(token, str)
                    or not token
                    or any(ord(char) < 33 or ord(char) > 126 for char in token)
                ):
                    raise ValueError()
            except (HistoryImportError, KeyError, TypeError, ValueError):
                raise RefreshError("AUTH_FAILED") from None

            started = clock()
            if mode == "baseline":
                control_request = initial_request()
                try:
                    control = json.loads(send(control_request, token))
                    if control["status"] != "Success" or control.get("errors") not in (
                        None,
                        [],
                    ):
                        raise ValueError()
                    path = control["data"]["url"]
                except (AttributeError, KeyError, TypeError, ValueError, RecursionError):
                    raise RefreshError("INVALID_RESPONSE") from None
                body = send(content_request(path, stamp(started), clock()), token)
                from nms_initial_decoder import InitialDecodeError, decode_initial_candidate

                try:
                    candidate = decode_initial_candidate(
                        body,
                        "initial-aixm-soap",
                        capture_started_utc=stamp(started),
                    )
                    candidate = promote_baseline(
                        candidate,
                        gates=activation_gates,
                        accepted_utc=stamp(clock()),
                    )
                except InitialDecodeError as error:
                    code = str(error)
                    if code in ("INITIAL_INPUT_TOO_LARGE", "INITIAL_XML_LIMIT"):
                        raise RefreshError("CANDIDATE_SIZE_LIMIT") from None
                    raise RefreshError("INVALID_CANDIDATE") from None
            else:
                request = delta_request(prior["watermark"], started)
                try:
                    body = send(request, token)
                    payload = strict_json(body)
                except HistoryImportError:
                    raise RefreshError("INVALID_RESPONSE") from None
                progress("Delta response accounted. Reconciling private state.")
                response_sha256 = hashlib.sha256(body).hexdigest()
                candidate, indexed_delta = prepare_delta(
                    db,
                    prior_state,
                    prior,
                    payload,
                    requested_since_utc=prior["watermark"],
                    received_utc=stamp(received_at),
                    request_started_utc=stamp(started),
                    max_bytes=MAX_DELTA_CANDIDATE_BYTES,
                    preserve_non_c070_conflicts=preserve_non_c070_conflicts,
                    isolate_revision_conflicts=isolate_revision_conflicts,
                    response_provenance=delta_provenance(db, body, stamp(received_at))
                    if isolate_revision_conflicts or prior.get("revision_quarantine")
                    else None,
                )
                del prior_state, payload, body

            if validate_candidate is not None:
                try:
                    validate_candidate(candidate)
                except PublicationError as error:
                    if str(error) == "PUBLIC_SNAPSHOT_SIZE_LIMIT":
                        raise RefreshError("CANDIDATE_SIZE_LIMIT") from None
                    raise RefreshError("PUBLICATION_FAILED") from None

            def check_acceptance(db, _state):
                last_io = db.execute(
                    "SELECT last_io FROM attempts WHERE id=?", (attempt,)
                ).fetchone()
                if instant(last_io[0]) > clock():
                    raise RefreshError("CLOCK_ROLLBACK")
                if mode == "delta" and instant(candidate["watermark"]) <= instant(
                    prior["watermark"]
                ):
                    raise RefreshError("CLOCK_ROLLBACK")

            result = accept_production_candidate(
                store,
                candidate,
                generated_utc=stamp(clock()),
                before_accept=before_accept,
                attempt=attempt,
                validate_state=check_acceptance,
                indexed_delta=indexed_delta,
                response_sha256=response_sha256,
            )
            result.update(
                {
                    "mode": mode,
                    "attempt": attempt,
                    "transport_invoked": True,
                    "live_network_authorized": False,
                }
            )
            return result
        except Exception as error:
            code = _failure_code(error)
            if attempt is not None:
                try:
                    store.failed(db, attempt, code, clock())
                except Exception:
                    raise RefreshError("PERSISTENCE_UNCERTAIN") from None
            raise RefreshError(code) from None
