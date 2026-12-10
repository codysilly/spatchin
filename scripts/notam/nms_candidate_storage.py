"""Lossless, bounded storage for private NMS candidates."""

import base64
import json
import zlib

from import_nms_history import HistoryImportError, strict_json
from nms_refresh import encode, source_record
from nms_refresh_contract import RefreshError


MAX_CANDIDATE_BYTES = 512 * 1024 * 1024
MAX_DELTA_CANDIDATE_BYTES = 640 * 1024 * 1024
COMPACT_PREFIX = "compact-v1:"
LEGACY_PREFIX = "zlib:"
_CHUNK_BYTES = 1024 * 1024


class CandidateError(Exception):
    CODES = frozenset(
        (
            "INVALID_CANDIDATE",
            "INVALID_RECORD",
            "RECORD_LIMIT",
            "OUTPUT_LIMIT",
            "CANDIDATE_SERIALIZATION_FAILED",
            "IDENTITY_CONFLICT",
            "CONFLICTING_UPDATE",
            "DELTA_GAP",
            "BASELINE_CUTOVER_REQUIRED",
            "STORE_STATE_INVALID",
            "LOCAL_FAILURE",
            "VALIDATION_REQUIRED",
        )
    )

    def __init__(self, code, *, unresolved_pair_sha256=None):
        super().__init__(code if code in self.CODES else "LOCAL_FAILURE")
        self.unresolved_pair_sha256 = unresolved_pair_sha256


def _exact(left, right):
    # JSON equality alone conflates booleans and numbers and ignores key order.
    return left is right or (left == right and encode(left) == encode(right))


def _feature_fields(record):
    feature = record["original_feature"]
    notam = source_record(feature)
    if notam["id"] != record["source_identity"]:
        raise ValueError()
    return notam, feature["properties"]["coreNOTAMData"].get("notamTranslation", [])


def _pack_record(record):
    if record["format"] != "NMS_GEOJSON_DELTA":
        return record
    notam, representations = _feature_fields(record)
    return {
        **record,
        "notam": None if _exact(record["notam"], notam) else record["notam"],
        "representations": [1]
        if _exact(record["representations"], representations)
        else [0, record["representations"]],
    }


def _unpack_record(record):
    if not isinstance(record, dict) or not isinstance(record["source_identity"], str):
        raise ValueError()
    if record["format"] == "NMS_GEOJSON_DELTA":
        notam, representations = _feature_fields(record)
        if record["notam"] is None:
            record["notam"] = notam
        elif not isinstance(record["notam"], dict):
            raise ValueError()
        reference = record["representations"]
        if not isinstance(reference, list) or not reference or type(reference[0]) is not int:
            raise ValueError()
        if reference == [1]:
            record["representations"] = representations
        elif len(reference) == 2 and reference[0] == 0:
            record["representations"] = reference[1]
        else:
            raise ValueError()
    elif record["format"] != "AIXM_5_1_INITIAL_LOAD":
        raise ValueError()
    return record


def _catalog_entry(entry, identity, *, reading):
    versions = entry["versions"]
    if not isinstance(versions, list) or not versions:
        raise ValueError()
    latest = versions[-1]
    current = entry["current"]
    if entry["identity"] != identity or latest["source_identity"] != identity:
        raise ValueError()
    if reading:
        for version in versions:
            _unpack_record(version)
            if version["source_identity"] != identity:
                raise ValueError()
        if type(current) is int:
            if current != len(versions) - 1:
                raise ValueError()
            entry["current"] = latest
        elif _unpack_record(current)["source_identity"] != identity:
            raise ValueError()
        return entry
    return {
        **entry,
        "current": len(versions) - 1 if _exact(current, latest) else _pack_record(current),
        "versions": [_pack_record(version) for version in versions],
    }


def _candidate_records(candidate, *, reading):
    if (
        not isinstance(candidate, dict)
        or type(candidate.get("schema")) is not int
        or candidate["schema"] != 1
        or not isinstance(candidate.get("catalog"), dict)
        or not isinstance(candidate.get("unresolved_records"), list)
        or not isinstance(candidate.get("revision_quarantine", {}), dict)
        or not isinstance(candidate.get("unresolved_revision_conflicts", []), list)
    ):
        raise ValueError()
    record = _unpack_record if reading else _pack_record
    result = candidate if reading else candidate.copy()
    result["catalog"] = {
        identity: _catalog_entry(entry, identity, reading=reading)
        for identity, entry in candidate["catalog"].items()
    }
    result["unresolved_records"] = [record(item) for item in candidate["unresolved_records"]]
    if "revision_quarantine" in candidate:
        quarantine = {}
        for identity, held in candidate["revision_quarantine"].items():
            if not isinstance(held["observations"], list):
                raise ValueError()
            entry = held if reading else held.copy()
            if "prior_catalog_entry" in held:
                entry["prior_catalog_entry"] = _catalog_entry(
                    held["prior_catalog_entry"], identity, reading=reading
                )
            entry["observations"] = [
                {**item, "record": record(item["record"])} for item in held["observations"]
            ]
            if any(item["record"]["source_identity"] != identity for item in entry["observations"]):
                raise ValueError()
            quarantine[identity] = entry
        result["revision_quarantine"] = quarantine
    if "unresolved_revision_conflicts" in candidate:
        conflicts = []
        for item in candidate["unresolved_revision_conflicts"]:
            entry = {**item, "incoming": record(item["incoming"])}
            if "prior" in entry:
                entry["prior"] = record(entry["prior"])
            conflicts.append(entry)
        result["unresolved_revision_conflicts"] = conflicts
    return result


def _capacity(raw_bytes, stored_bytes, representation, limit):
    return {
        "representation": representation,
        "candidate_raw_bytes": raw_bytes,
        "candidate_stored_bytes": stored_bytes,
        "candidate_limit_bytes": limit,
        "candidate_remaining_bytes": limit - raw_bytes,
        "candidate_warning": "CANDIDATE_APPROACHING_LIMIT" if raw_bytes * 5 >= limit * 4 else None,
    }


def _json_chunks(candidate):
    encoder = json.JSONEncoder(ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    buffer = bytearray()
    for piece in encoder.iterencode(candidate):
        buffer.extend(piece.encode())
        if len(buffer) >= _CHUNK_BYTES:
            yield buffer
            buffer.clear()
    if buffer:
        yield buffer


def _serialize(candidate, max_bytes, *, compress):
    size = 0
    compressor = zlib.compressobj(level=1) if compress else None
    compressed = bytearray()
    try:
        compact = _candidate_records(candidate, reading=False)
        for chunk in _json_chunks(compact):
            size += len(chunk)
            if size > max_bytes:
                raise CandidateError("OUTPUT_LIMIT")
            if compressor is not None:
                compressed.extend(compressor.compress(chunk))
    except (
        AttributeError,
        IndexError,
        KeyError,
        TypeError,
        ValueError,
        RecursionError,
        RefreshError,
    ):
        raise CandidateError("CANDIDATE_SERIALIZATION_FAILED") from None
    if compressor is not None:
        compressed.extend(compressor.flush())
    return size, compressed


def check_compact_size(candidate, max_bytes):
    _serialize(candidate, max_bytes, compress=False)


def encode_candidate(candidate):
    size, compressed = _serialize(candidate, MAX_DELTA_CANDIDATE_BYTES, compress=True)
    stored = COMPACT_PREFIX + base64.b64encode(compressed).decode("ascii")
    return stored, _capacity(size, len(stored), "compact-v1", MAX_DELTA_CANDIDATE_BYTES)


def decode_candidate(encoded):
    try:
        if not isinstance(encoded, str):
            raise ValueError()
        limit = MAX_DELTA_CANDIDATE_BYTES
        compact = encoded.startswith(COMPACT_PREFIX)
        legacy_compressed = encoded.startswith(LEGACY_PREFIX)
        prefix = COMPACT_PREFIX if compact else LEGACY_PREFIX if legacy_compressed else ""
        # Bound the encoded input before allocating decoded or decompressed buffers.
        # The margin exceeds zlib's maximum overhead for a stream at this limit.
        wire_limit = limit + limit // 1000 + 65536 if prefix else limit
        if len(encoded) - len(prefix) > 4 * ((wire_limit + 2) // 3):
            raise ValueError()
        payload = base64.b64decode(encoded[len(prefix) :], validate=True)
        if prefix:
            inflater = zlib.decompressobj()
            payload = inflater.decompress(payload, limit + 1)
            if not inflater.eof or inflater.unused_data or inflater.unconsumed_tail:
                raise ValueError()
        size = len(payload)
        if size > limit:
            raise ValueError()
        candidate = strict_json(payload) if compact else json.loads(payload)
        del payload
        if compact:
            candidate = _candidate_records(candidate, reading=True)
        representation = "compact-v1" if compact else "zlib" if legacy_compressed else "json"
        return candidate, _capacity(size, len(encoded), representation, limit)
    except (
        AttributeError,
        IndexError,
        KeyError,
        TypeError,
        ValueError,
        RecursionError,
        zlib.error,
        HistoryImportError,
        RefreshError,
    ):
        raise CandidateError("STORE_STATE_INVALID") from None
