"""Bounded NMS baseline, reconciliation, and private publication contracts.

This module has no collector, transport, credential, scheduler, or public writer.
It adapts SPA-58 private records into
an explicitly non-activated candidate, reconciles supplied GeoJSON deltas, and can
store candidate bytes transactionally in the existing NMS Store state without
changing the accepted snapshot, baseline flag, or watermark unless the caller
explicitly supplies and passes the production cutover gates.
"""

from __future__ import annotations

import base64
import copy
from collections.abc import Mapping
from datetime import timedelta
import hashlib
import json
import re

from c070_notam_partition import load_registry, load_versioned_registry
from nms_candidate_storage import (
    MAX_CANDIDATE_BYTES as MAX_CANDIDATE_BYTES,
    CandidateError as CandidateError,
    check_compact_size,
    encode_candidate,
)
from nms_refresh import encode, payload_features, source_record
from nms_refresh_contract import RefreshError, instant, resource_exhausted, stamp


MAX_RECORDS = 100_000
DISPLAY_LIMIT = 30
INCOMPLETE_WARNING = "Incomplete — conflicting FAA record withheld."


def _one(values):
    return values[0] if isinstance(values, list) and len(values) == 1 else None


def _exact_strings(values):
    if not isinstance(values, list) or any(not isinstance(value, str) for value in values):
        raise CandidateError("INVALID_RECORD")
    return list(values)


def _candidate_bytes(value):
    try:
        return encode(value)
    except (TypeError, ValueError, RecursionError):
        raise CandidateError("CANDIDATE_SERIALIZATION_FAILED") from None


def _size(value):
    return len(_candidate_bytes(value))


def _registry_indexes(registry):
    registry = load_versioned_registry() if registry is None else load_registry(registry)
    codes = {}
    by_icao = {}
    for entry in registry.values():
        by_icao[entry["icao"]] = entry
        codes[entry["iata"]] = entry["icao"]
        codes[entry["icao"]] = entry["icao"]
    return registry, codes, by_icao


def _initial_current(record):
    identifiers = _exact_strings(record.get("source_identifiers"))
    source_id = record.get("source_message_id")
    notam = record.get("notam")
    representations = record.get("representations")
    classifications = _exact_strings(record.get("classifications", []))
    last_updated = _exact_strings(record.get("source_last_updated", []))
    airports = record.get("accepted_airports")
    if (
        not isinstance(source_id, str)
        or not source_id
        or not isinstance(notam, dict)
        or not isinstance(representations, list)
        or not isinstance(airports, list)
        or any(not isinstance(code, str) for code in airports)
    ):
        raise CandidateError("INVALID_RECORD")
    for values in notam.values():
        _exact_strings(values)
    return source_id, {
        "format": "AIXM_5_1_INITIAL_LOAD",
        "source_identity": source_id,
        "source_message_id": source_id,
        "source_identifiers": identifiers,
        "source_gml_ids": _exact_strings(record.get("source_gml_ids", [])),
        "source_aliases": _exact_strings(record.get("source_event_aliases", [])),
        "notam": copy.deepcopy(notam),
        "representations": copy.deepcopy(representations),
        "classifications": classifications,
        "last_updated": last_updated,
        "airport_associations": sorted(set(airports)),
        "association_evidence": copy.deepcopy(record.get("association_evidence", {})),
        "association_status": record.get("status"),
    }


class InitialCandidateSink:
    """Callable bounded adapter used directly as SPA-58's streaming record sink."""

    def __init__(
        self,
        *,
        capture_started_utc,
        registry=None,
        max_records=MAX_RECORDS,
        max_bytes=MAX_CANDIDATE_BYTES,
    ):
        _, _, self.by_icao = _registry_indexes(registry)
        self.started = stamp(instant(capture_started_utc))
        if (
            type(max_records) is not int
            or type(max_bytes) is not int
            or min(max_records, max_bytes) < 1
        ):
            raise CandidateError("INVALID_CANDIDATE")
        self.max_records = max_records
        self.max_bytes = max_bytes
        self.catalog = {}
        self.unresolved = []
        self.seen_source_ids = set()
        self.counts = {
            "input_records": 0,
            "associated_records": 0,
            "unresolved_records": 0,
            "duplicate_replays": 0,
            "identity_conflicts": 0,
        }

    def __call__(self, record):
        self.counts["input_records"] += 1
        if self.counts["input_records"] > self.max_records:
            raise CandidateError("RECORD_LIMIT")
        source_id, current = _initial_current(record)
        if source_id in self.seen_source_ids:
            self.counts["identity_conflicts"] += 1
            raise CandidateError("IDENTITY_CONFLICT")
        self.seen_source_ids.add(source_id)
        if any(code not in self.by_icao for code in current["airport_associations"]):
            raise CandidateError("INVALID_RECORD")
        if current["association_status"] != "associated":
            self.unresolved.append(current)
            self.counts["unresolved_records"] += 1
            return
        entry = {
            "identity": source_id,
            "current": current,
            "versions": [copy.deepcopy(current)],
            "lifecycle": "UNINTERPRETED",
        }
        self.catalog[source_id] = entry
        self.counts["associated_records"] += 1

    def finish(self):
        candidate = {
            "schema": 1,
            "kind": "NMS_PRIVATE_BASELINE_CANDIDATE",
            "capture_started_utc": self.started,
            "first_delta_lower_bound_utc": instant(self.started).replace(microsecond=0).isoformat(),
            "coverage": "UNKNOWN",
            "baseline_established": False,
            "watermark": None,
            "activation_diagnostic": "BASELINE_CUTOVER_REQUIRED",
            "catalog": self.catalog,
            "unresolved_records": self.unresolved,
            "audit": self.counts,
        }
        if _size(candidate) > self.max_bytes:
            raise CandidateError("OUTPUT_LIMIT")
        return copy.deepcopy(candidate)


def build_initial_candidate(
    records,
    *,
    capture_started_utc,
    registry=None,
    max_records=MAX_RECORDS,
    max_bytes=MAX_CANDIDATE_BYTES,
):
    """Build a bounded private candidate from an iterable of SPA-58 records."""
    sink = InitialCandidateSink(
        capture_started_utc=capture_started_utc,
        registry=registry,
        max_records=max_records,
        max_bytes=max_bytes,
    )
    for record in records:
        sink(record)
    return sink.finish()


REQUIRED_ACTIVATION_GATES = frozenset(
    (
        "initial_load_validated",
        "all_classifications_requested",
        "c070_registry_validated",
        "message_identity_validated",
        "airport_association_validated",
        "account_history_validated",
        "capture_start_recorded",
    )
)


def promote_baseline(candidate, *, gates, accepted_utc, max_bytes=MAX_CANDIDATE_BYTES):
    """Return an activated baseline after explicit, auditable validation gates.

    This pure function never opens a Store.  The first delta lower bound is the
    capture start floored to a whole second and moved back one second.  That is a
    client replay overlap, not a statement about provider snapshot semantics.
    """
    if (
        not isinstance(candidate, dict)
        or candidate.get("schema") != 1
        or candidate.get("baseline_established") is not False
        or candidate.get("watermark") is not None
        or not isinstance(gates, dict)
        or any(gates.get(name) is not True for name in REQUIRED_ACTIVATION_GATES)
        or set(gates) != REQUIRED_ACTIVATION_GATES
    ):
        raise CandidateError("VALIDATION_REQUIRED")
    accepted = instant(accepted_utc)
    started = instant(candidate.get("capture_started_utc"))
    if accepted < started or accepted - started > timedelta(hours=24):
        raise CandidateError("DELTA_GAP")
    result = copy.deepcopy(candidate)
    watermark = started.replace(microsecond=0) - timedelta(seconds=1)
    result.update(
        {
            "kind": "NMS_PRIVATE_ACCEPTED_BASELINE",
            "baseline_established": True,
            "watermark": stamp(watermark),
            "coverage": "UNKNOWN",
            "activation_diagnostic": "ACCEPTED_PRIVATE_BASELINE",
            "accepted_utc": stamp(accepted),
            "activation_gates": copy.deepcopy(gates),
        }
    )
    if _size(result) > max_bytes:
        raise CandidateError("OUTPUT_LIMIT")
    return result


def _delta_airports(record, codes):
    values = [
        record.get(name)
        for name in ("location", "icaoLocation")
        if record.get(name) not in (None, "")
    ]
    if any(not isinstance(value, str) for value in values):
        return [], "invalid"
    matches = {codes[value.strip().upper()] for value in values if value.strip().upper() in codes}
    if len(matches) > 1:
        return [], "conflicting"
    return sorted(matches), "associated" if matches else "unresolved"


def literal_airports(current, codes):
    """Include both literal locations even if ordinary association is withheld."""
    record = source_record(current["original_feature"])
    airports = set(current["airport_associations"])
    for field in ("location", "icaoLocation"):
        value = record.get(field)
        if isinstance(value, str) and value.strip().upper() in codes:
            airports.add(codes[value.strip().upper()])
    return sorted(airports)


def _quarantine_delta(result, features, codes, received, provenance, *, isolate, history):
    """Hold the whole identity when distinct GeoJSON originals share one revision."""
    quarantine = result.get("revision_quarantine", {})
    if not quarantine and not isolate:
        return set(), 0
    incoming = {}
    for index, feature in enumerate(features):
        record = source_record(feature)
        incoming.setdefault(record["id"], []).append((index, feature, record))
    catalog = result["catalog"]
    unresolved = {}
    for current in result["unresolved_records"]:
        identity = current.get("source_identity")
        if identity in incoming:
            unresolved[identity] = current
    skipped = set()
    created = 0
    for identity, rows in incoming.items():
        held = quarantine.get(identity)
        prior_entry = catalog.get(identity)
        prior = prior_entry["current"] if prior_entry else unresolved.get(identity)
        if held is None:
            if not isolate:
                continue
            revisions = {}
            if prior and prior["format"] == "NMS_GEOJSON_DELTA":
                key = instant(_one(prior["last_updated"]))
                revisions[key] = prior["original_feature"]
            conflicts = set()
            for _, feature, record in rows:
                key = instant(record["lastUpdated"])
                if revisions.setdefault(key, feature) != feature:
                    conflicts.add(key)
            if not conflicts:
                continue
            if prior and prior["format"] != "NMS_GEOJSON_DELTA":
                # Keep the existing cross-format validation and cutover safeguards.
                raise CandidateError("CONFLICTING_UPDATE")
            held = {
                "conflicting_revisions_utc": [stamp(key) for key in sorted(conflicts)],
                "airport_associations": [],
                "observations": [],
            }
            quarantine[identity] = held
            created += 1
            if prior_entry:
                held["prior_catalog_entry"] = catalog.pop(identity)
        elif prior_entry:
            raise CandidateError("INVALID_CANDIDATE")
        else:
            held = quarantine[identity] = {**held, "observations": list(held["observations"])}

        observations = held["observations"]
        known = {_feature_key(item["record"]["original_feature"]) for item in observations}
        has_prior, contains = history(identity) if history else (False, lambda _key: False)
        airports = set(held["airport_associations"])
        currents = [
            _delta_current(feature, record, *_delta_airports(record, codes), received)
            for _, feature, record in rows
        ]
        if prior is not None and not observations and not has_prior:
            currents.insert(0, prior)
        for current in currents:
            feature = current["original_feature"]
            if current["association_status"] == "invalid" or feature.get("type") != "Feature":
                raise CandidateError("INVALID_RECORD")
            locations = literal_airports(current, codes)
            airports.update(locations)
            key = _feature_key(feature)
            if key not in known and not contains(key):
                if provenance is None:
                    raise CandidateError("CONFLICTING_UPDATE")
                digest = provenance(current)
                if not isinstance(digest, str) or not re.fullmatch("[0-9a-f]{64}", digest):
                    raise CandidateError("CONFLICTING_UPDATE")
                observations.append(
                    {
                        "record": current,
                        "response_sha256": digest,
                        "literal_airports": locations,
                    }
                )
                known.add(key)
        held["airport_associations"] = sorted(airports)
        skipped.update(index for index, _, _ in rows)
    if quarantine:
        result["revision_quarantine"] = quarantine
    return skipped, created


def incomplete_airports(candidate):
    return {
        code
        for held in candidate.get("revision_quarantine", {}).values()
        for code in held["airport_associations"]
    }


def _logical_initial_value(current, name):
    return _one(current["notam"].get(name, []))


def _same_logical_notice(initial, delta, airports, association_status):
    for name in ("number", "text", "issued", "effectiveStart", "effectiveEnd", "type"):
        left = _logical_initial_value(initial, name)
        right = delta.get(name)
        if left is None or not isinstance(right, str) or left != right:
            return False
    classifications = initial.get("classifications")
    if (
        not isinstance(classifications, list)
        or len(classifications) != 1
        or not isinstance(delta.get("classification"), str)
        or classifications[0] != delta["classification"]
    ):
        return False
    if (
        initial.get("association_status") != association_status
        or initial.get("airport_associations") != airports
    ):
        return False
    initial_cancellation = initial.get("notam", {}).get("cancelationDate", [])
    if not isinstance(initial_cancellation, list) or len(initial_cancellation) > 1:
        return False
    delta_has_cancellation = "cancelationDate" in delta
    if bool(initial_cancellation) != delta_has_cancellation:
        return False
    if initial_cancellation and (
        not isinstance(delta["cancelationDate"], str)
        or initial_cancellation[0] != delta["cancelationDate"]
    ):
        return False
    return True


def _delta_current(feature, record, airports, association_status, received):
    original = copy.deepcopy(feature)
    original_data = original["properties"]["coreNOTAMData"]
    return {
        "format": "NMS_GEOJSON_DELTA",
        "source_identity": record["id"],
        "notam": original_data["notam"],
        "representations": original_data.get("notamTranslation", []),
        "classifications": [record["classification"]]
        if isinstance(record.get("classification"), str)
        else [],
        "last_updated": [record["lastUpdated"]],
        "airport_associations": airports,
        "association_status": association_status,
        "original_feature": original,
        "received_utc": stamp(received),
    }


def _feature_key(feature):
    try:
        return json.dumps(feature, sort_keys=True, ensure_ascii=False, allow_nan=False)
    except (TypeError, ValueError, RecursionError):
        raise CandidateError("CANDIDATE_SERIALIZATION_FAILED") from None


def _revision_key(record):
    return record["id"], instant(record["lastUpdated"])


def _archived_revision(current):
    if not isinstance(current, dict) or current.get("format") != "NMS_GEOJSON_DELTA":
        raise CandidateError("INVALID_CANDIDATE")
    try:
        key = _revision_key(source_record(current.get("original_feature")))
        updated = instant(_one(current.get("last_updated")))
    except RefreshError:
        raise CandidateError("INVALID_CANDIDATE") from None
    if (
        key != (current.get("source_identity"), updated)
        or current.get("association_status") != "unresolved"
        or current.get("airport_associations") != []
    ):
        raise CandidateError("INVALID_CANDIDATE")
    return key


def _private_conflict_skips(result, features, codes, received, *, expected_pairs=None):
    """Plan private preservation before reconciliation, independent of response order.

    Keep the existing private unresolved index, not an authoritative revision.
    New archive entries contain both originals, including for same-response pairs.
    The legacy digest-bound recovery entry is read without changing its bytes.
    """
    groups = {}
    catalog_identities = set()
    for index, feature in enumerate(features):
        try:
            record = source_record(feature)
        except RefreshError:
            raise CandidateError("INVALID_RECORD") from None
        key = _revision_key(record)
        if _delta_airports(record, codes)[0]:
            catalog_identities.add(key[0])
        group = groups.setdefault(key, {"incoming": [], "known": {}, "initial": False})
        group["incoming"].append((index, feature))

    identities = {identity for identity, _revision in groups}

    def remember(current):
        if current.get("source_identity") not in identities:
            return
        updated = _one(current.get("last_updated", []))
        if updated is None:
            return
        key = current.get("source_identity"), instant(updated)
        group = groups.get(key)
        if group is None:
            return
        if current.get("format") != "NMS_GEOJSON_DELTA":
            group["initial"] = True
            return
        feature = current.get("original_feature")
        record = source_record(feature)
        if _revision_key(record) != key:
            raise CandidateError("INVALID_CANDIDATE")
        group["known"].setdefault(_feature_key(feature), current)

    for current in result["unresolved_records"]:
        remember(current)
    archive = result.get("unresolved_revision_conflicts", [])
    if not isinstance(archive, list):
        raise CandidateError("INVALID_CANDIDATE")
    for conflict in archive:
        if not isinstance(conflict, dict) or not isinstance(conflict.get("pair_sha256"), str):
            raise CandidateError("INVALID_CANDIDATE")
        incoming = conflict.get("incoming")
        key = _archived_revision(incoming)
        prior = conflict.get("prior")
        if "prior" in conflict and _archived_revision(prior) != key:
            raise CandidateError("INVALID_CANDIDATE")
        group = groups.get(key)
        if group is None:
            continue
        if prior is not None:
            remember(prior)
        # Old manual recovery entries store the first original in unresolved_records.
        if not any(
            hashlib.sha256(
                _candidate_bytes([known["original_feature"], incoming["original_feature"]])
            ).hexdigest()
            == conflict["pair_sha256"]
            for known in group["known"].values()
        ):
            raise CandidateError("INVALID_CANDIDATE")
        remember(incoming)

    skips = {}
    preserved = 0
    remaining = set(expected_pairs or ())
    for (identity, _revision), group in groups.items():
        known = group["known"]
        variants = dict(known)
        for _index, feature in group["incoming"]:
            record = source_record(feature)
            airports, status = _delta_airports(record, codes)
            key = _feature_key(feature)
            if key not in variants:
                variants[key] = _delta_current(feature, record, airports, status, received)
        if len(variants) < 2:
            # The old insertion path does not compare a newly associated record
            # against the private unresolved index.
            if group["initial"] and any(
                _delta_airports(source_record(feature), codes)[0]
                for _index, feature in group["incoming"]
            ):
                raise CandidateError("CONFLICTING_UPDATE")
            continue
        has_new_variant = set(variants) != set(known)
        if expected_pairs is not None and (
            len(known) != 1
            or len(variants) != 2
            or identity in catalog_identities
            or identity in result["catalog"]
        ):
            raise CandidateError("CONFLICTING_UPDATE")
        if group["initial"] or (identity in catalog_identities and has_new_variant):
            raise CandidateError("CONFLICTING_UPDATE")
        if identity in result["catalog"]:
            prior = result["catalog"][identity]["current"]
            prior_updated = _one(prior.get("last_updated", []))
            if prior_updated is None or instant(prior_updated) <= _revision or has_new_variant:
                raise CandidateError("CONFLICTING_UPDATE")
        for current in variants.values():
            feature = current["original_feature"]
            record = source_record(feature)
            airports, status = _delta_airports(record, codes)
            if (
                feature.get("type") != "Feature"
                or airports
                or status != "unresolved"
                or current["association_status"] != "unresolved"
                or current["airport_associations"] != []
                or not any(
                    isinstance(record.get(name), str) and record[name].strip()
                    for name in ("location", "icaoLocation")
                )
            ):
                raise CandidateError("CONFLICTING_UPDATE")

        anchor_key, anchor = next(iter(variants.items()))
        for key, current in variants.items():
            if key == anchor_key or key in known:
                continue
            pair_sha256 = hashlib.sha256(
                _candidate_bytes([anchor["original_feature"], current["original_feature"]])
            ).hexdigest()
            if expected_pairs is not None:
                if pair_sha256 not in remaining:
                    raise CandidateError("CONFLICTING_UPDATE")
                remaining.remove(pair_sha256)
            result.setdefault("unresolved_revision_conflicts", []).append(
                {
                    "pair_sha256": pair_sha256,
                    "prior": copy.deepcopy(anchor),
                    "incoming": copy.deepcopy(current),
                }
            )
            preserved += 1
        seen = set(known)
        for index, feature in group["incoming"]:
            key = _feature_key(feature)
            replay = key in seen
            # For a new group, pass one original to the existing unresolved
            # index. All other originals are already in the private archive.
            if known or key != anchor_key or replay:
                skips[index] = replay
            seen.add(key)
    if remaining:
        raise CandidateError("CONFLICTING_UPDATE")
    return skips, preserved


def reconcile_delta(
    candidate,
    payload,
    *,
    requested_since_utc,
    received_utc,
    request_started_utc=None,
    registry=None,
    max_records=MAX_RECORDS,
    max_bytes=MAX_CANDIDATE_BYTES,
    compact=False,
    preserve_unresolved_pair=None,
    preserve_non_c070_conflicts=False,
    preserve_unresolved_pairs=None,
    isolate_revision_conflicts=False,
    response_provenance=None,
    indexed_history=None,
):
    """Reconcile a global GeoJSON delta without deleting absent records."""
    if (
        not isinstance(candidate, dict)
        or candidate.get("schema") != 1
        or type(candidate.get("baseline_established")) is not bool
        or (candidate.get("baseline_established") is True and candidate.get("watermark") is None)
        or (
            candidate.get("baseline_established") is False
            and candidate.get("watermark") is not None
        )
        or not isinstance(candidate.get("catalog"), dict)
        or not isinstance(candidate.get("unresolved_records"), list)
    ):
        raise CandidateError("INVALID_CANDIDATE")
    if (
        sum(
            (
                bool(preserve_non_c070_conflicts),
                preserve_unresolved_pair is not None,
                preserve_unresolved_pairs is not None,
                bool(isolate_revision_conflicts),
            )
        )
        > 1
    ):
        raise CandidateError("INVALID_CANDIDATE")
    _, codes, _ = _registry_indexes(registry)
    requested = instant(requested_since_utc)
    received = instant(received_utc)
    request_started = instant(request_started_utc or received_utc)
    if requested > request_started or request_started > received:
        raise CandidateError("INVALID_CANDIDATE")
    if received - requested > timedelta(hours=24):
        raise CandidateError("DELTA_GAP")
    features = payload_features(payload)
    if len(features) > max_records:
        raise CandidateError("RECORD_LIMIT")
    if compact:
        # Revisions and evidence are immutable during reconciliation. Copy each
        # container that is modified and each catalog entry when it changes.
        result = {
            **candidate,
            "catalog": candidate["catalog"].copy(),
            "unresolved_records": list(candidate["unresolved_records"]),
        }
        if "revision_quarantine" in candidate:
            result["revision_quarantine"] = candidate["revision_quarantine"].copy()
        if "unresolved_revision_conflicts" in candidate:
            result["unresolved_revision_conflicts"] = list(
                candidate["unresolved_revision_conflicts"]
            )
    else:
        result = copy.deepcopy(candidate)
    catalog = result["catalog"]
    try:
        quarantined, newly_quarantined = _quarantine_delta(
            result,
            features,
            codes,
            received,
            response_provenance,
            isolate=isolate_revision_conflicts,
            history=indexed_history,
        )
    except RefreshError:
        raise CandidateError("INVALID_RECORD") from None
    plan_private_conflicts = preserve_non_c070_conflicts or preserve_unresolved_pairs is not None
    skips, privately_preserved = (
        _private_conflict_skips(
            result, features, codes, received, expected_pairs=preserve_unresolved_pairs
        )
        if plan_private_conflicts
        else ({}, 0)
    )
    unresolved_by_identity = {}
    for unresolved in result["unresolved_records"]:
        identity = unresolved.get("source_identity") if isinstance(unresolved, dict) else None
        if isinstance(identity, str):
            unresolved_by_identity.setdefault(identity, []).append(unresolved)
    baseline_unresolved = {
        identity: versions[-1] for identity, versions in unresolved_by_identity.items()
    }
    audit = {
        "received": len(features),
        "inserted": 0,
        "updated": 0,
        "replayed": 0,
        "cancellation_signals_preserved": 0,
        "unresolved": 0,
        "stale_ignored": 0,
        "missing_prior_records_preserved": 0,
    }
    touched = set()
    preserved_pair = False
    for index, feature in enumerate(features):
        try:
            record = source_record(feature)
        except RefreshError:
            raise CandidateError("INVALID_RECORD") from None
        identity = record["id"]
        airports, association_status = _delta_airports(record, codes)
        current = _delta_current(feature, record, airports, association_status, received)
        if record.get("type") in ("C", "NOTAMC") or "cancelationDate" in record:
            audit["cancellation_signals_preserved"] += 1
        if index in quarantined:
            continue
        if index in skips:
            audit["replayed"] += int(skips[index])
            continue
        prior = catalog.get(identity)
        if prior is None:
            if association_status == "associated":
                catalog[identity] = {
                    "identity": identity,
                    "current": current,
                    "versions": [current],
                    "lifecycle": "UNINTERPRETED",
                }
                audit["inserted"] += 1
                touched.add(identity)
            else:
                prior_unresolved = unresolved_by_identity.get(identity, [])
                if prior_unresolved:
                    previous = prior_unresolved[-1]
                    previous_updated = _one(previous.get("last_updated", []))
                    if previous_updated is None:
                        raise CandidateError("BASELINE_CUTOVER_REQUIRED")
                    new_time = instant(record["lastUpdated"])
                    old_time = instant(previous_updated)
                    if new_time < old_time:
                        audit["stale_ignored"] += 1
                        continue
                    if new_time == old_time:
                        if (
                            previous["format"] == "NMS_GEOJSON_DELTA"
                            and previous.get("original_feature") == feature
                        ) or (
                            previous["format"] == "AIXM_5_1_INITIAL_LOAD"
                            and _same_logical_notice(previous, record, airports, association_status)
                        ):
                            audit["replayed"] += 1
                            continue
                        pair_sha = None
                        if (
                            previous is baseline_unresolved.get(identity)
                            and previous["format"] == "NMS_GEOJSON_DELTA"
                            and previous["association_status"] == association_status == "unresolved"
                            and previous["airport_associations"] == airports == []
                        ):
                            pair_sha = hashlib.sha256(
                                _candidate_bytes([previous["original_feature"], feature])
                            ).hexdigest()
                            # Retain the second original separately. Neither variant becomes
                            # the current revision for the catalog or the unresolved index.
                            if not preserved_pair and pair_sha == preserve_unresolved_pair:
                                result.setdefault("unresolved_revision_conflicts", []).append(
                                    {"pair_sha256": pair_sha, "incoming": current}
                                )
                                preserved_pair = True
                                continue
                        raise CandidateError("CONFLICTING_UPDATE", unresolved_pair_sha256=pair_sha)
                result["unresolved_records"].append(current)
                unresolved_by_identity.setdefault(identity, []).append(current)
                audit["unresolved"] += 1
            continue
        previous = prior["current"]
        previous_updated = _one(previous.get("last_updated", []))
        if previous_updated is None:
            raise CandidateError("BASELINE_CUTOVER_REQUIRED")
        new_time = instant(record["lastUpdated"])
        old_time = instant(previous_updated)
        if new_time < old_time:
            audit["stale_ignored"] += 1
            touched.add(identity)
            continue
        if new_time == old_time:
            if (
                previous["format"] == "NMS_GEOJSON_DELTA"
                and previous.get("original_feature") == feature
            ) or (
                previous["format"] == "AIXM_5_1_INITIAL_LOAD"
                and _same_logical_notice(previous, record, airports, association_status)
            ):
                audit["replayed"] += 1
                touched.add(identity)
                continue
            raise CandidateError("CONFLICTING_UPDATE")
        old_airports = set(previous.get("airport_associations", []))
        if old_airports and old_airports != set(airports):
            raise CandidateError("CONFLICTING_UPDATE")
        catalog[identity] = {**prior, "versions": [*prior["versions"], current], "current": current}
        audit["updated"] += 1
        touched.add(identity)
    if preserve_unresolved_pair is not None:
        if not preserved_pair:
            raise CandidateError("CONFLICTING_UPDATE")
        audit["unresolved_revision_conflicts_preserved"] = 1
    if plan_private_conflicts:
        audit["unresolved_revision_conflicts_preserved"] = privately_preserved
    if isolate_revision_conflicts or quarantined:
        audit["quarantined_identities_added"] = newly_quarantined
        audit["quarantined_records_withheld"] = len(quarantined)
    audit["missing_prior_records_preserved"] = len(catalog) - len(touched)
    result["delta_candidate"] = {
        "requested_since_utc": stamp(requested),
        "received_utc": stamp(received),
        # Advance from the acquisition request start, not response receipt.  The
        # one-second overlap is a client replay guard, not a provider-cutoff claim.
        "request_started_utc": stamp(request_started),
        "proposed_replay_cursor_utc": stamp(
            request_started.replace(microsecond=0) - timedelta(seconds=1)
        ),
        "audit": audit,
    }
    if result["baseline_established"]:
        result["watermark"] = result["delta_candidate"]["proposed_replay_cursor_utc"]
        result["activation_diagnostic"] = "ACCEPTED_PRIVATE_BASELINE"
    else:
        result["watermark"] = None
        result["activation_diagnostic"] = "BASELINE_CUTOVER_REQUIRED"
    if indexed_history is not None:
        # The indexed caller limits the complete transaction write set.
        pass
    elif compact:
        check_compact_size(result, max_bytes)
    elif _size(result) > max_bytes:
        raise CandidateError("OUTPUT_LIMIT")
    return result


def continuity_report(
    candidate,
    *,
    now_utc,
    baseline_inclusion_proven=False,
    delta_ordering_proven=False,
    account_scope_proven=False,
    ledger_budget=None,
    external_activity_attested=False,
):
    """Evaluate cutover evidence without changing baseline or watermark."""
    try:
        lower = instant(candidate["first_delta_lower_bound_utc"])
        now = instant(now_utc)
    except Exception:
        raise CandidateError("INVALID_CANDIDATE") from None
    gap = now - lower > timedelta(hours=24)
    budget_ok = bool(ledger_budget and ledger_budget.get("ledger_time_eligible"))
    gates = {
        "initial_inclusion_proven": bool(baseline_inclusion_proven),
        "delta_ordering_proven": bool(delta_ordering_proven),
        "account_scope_proven": bool(account_scope_proven),
        "within_24_hour_lookback": not gap,
        "ledger_budget_eligible": budget_ok,
        "external_activity_attested": bool(external_activity_attested),
    }
    diagnostic = (
        "DELTA_GAP"
        if gap
        else "BASELINE_CUTOVER_REQUIRED"
        if not all(gates.values())
        else "CUTOVER_EVIDENCE_COMPLETE_NOT_ACTIVATED"
    )
    return {
        "gates": gates,
        "diagnostic": diagnostic,
        "proposed_first_delta_lower_bound_utc": stamp(lower),
        "baseline_established": False,
        "watermark": None,
        "bulk_budget": "one account-wide bulk acquisition per 24 hours",
        "data_budget": "one account-wide data/delta acquisition per 3 minutes",
        "delta_lookback": "24 hours",
    }


def accept_private_candidate(store, candidate, *, before_accept=None):
    """Persist candidate bytes in existing Store state without replacing its snapshot."""
    body = encode(candidate)
    if before_accept is not None:
        try:
            before_accept(body)
        except Exception:
            raise CandidateError("LOCAL_FAILURE") from None
    with store.connect() as db, store.transaction(db):
        state = store.load(db)
        if (
            state["active"] is not None
            or state["recovery"] is not None
            or state["baseline"] is not False
            or state["watermark"] is not None
        ):
            raise CandidateError("STORE_STATE_INVALID")
        state["offline_candidate_b64"] = base64.b64encode(body).decode()
        state["offline_candidate_status"] = "PRIVATE_ONLY_NOT_ACTIVATED"
        store.save(db, state)
    return {
        "status": "PRIVATE_ONLY_NOT_ACTIVATED",
        "bytes": len(body),
        "baseline_established": False,
        "watermark": None,
    }


def publication_snapshot(candidate, *, generated_utc, registry=None):
    """Build the private Task-2 handoff for all 130 C070 airports.

    Browser selection is intentionally absent.  Representation objects retain
    their provider type and field name; no ICAO or formatted text is relabelled
    as LOCAL_FORMAT.
    """
    _, _, by_icao = _registry_indexes(registry)
    if not isinstance(candidate, dict) or not isinstance(candidate.get("catalog"), Mapping):
        raise CandidateError("INVALID_CANDIDATE")
    generated = stamp(instant(generated_utc))
    airports = {
        code: {
            "completeness": "UNKNOWN",
            "notices": [],
            "warning": "NMS coverage and current operational applicability are UNKNOWN.",
        }
        for code in sorted(by_icao)
    }
    for code in incomplete_airports(candidate):
        airports[code].update(completeness="INCOMPLETE", warning=INCOMPLETE_WARNING)
    for entry in candidate["catalog"].values():
        current = entry["current"]
        for code in current.get("airport_associations", []):
            if code not in airports:
                raise CandidateError("INVALID_RECORD")
            fields = current["notam"]
            if current["format"] == "AIXM_5_1_INITIAL_LOAD":
                notice = {
                    name: _one(fields.get(name, []))
                    for name in (
                        "number",
                        "text",
                        "issued",
                        "effectiveStart",
                        "effectiveEnd",
                        "type",
                    )
                }
                notice["id"] = current["source_identity"]
            else:
                notice = {
                    name: fields.get(name)
                    for name in (
                        "id",
                        "number",
                        "text",
                        "issued",
                        "effectiveStart",
                        "effectiveEnd",
                        "type",
                    )
                }
            notice.update(
                {
                    "representations": copy.deepcopy(current.get("representations", [])),
                    "classifications": copy.deepcopy(current.get("classifications", [])),
                    "retrieved_utc": current.get(
                        "received_utc", candidate.get("capture_completed_utc", generated)
                    ),
                    "source": "FAA NMS service response",
                    "warnings": ["Lifecycle and runway status are not inferred."],
                }
            )
            airports[code]["notices"].append(notice)
    return {
        "schema": 1,
        "retrieved_utc": generated,
        "coverage": candidate.get("coverage", "UNKNOWN"),
        "watermark_utc": candidate.get("watermark"),
        "publication": {
            "automatic_updates": False,
            "status": "PRIVATE_CANDIDATE_NOT_PUBLISHED",
            "source": "FAA NMS service response",
            "provider_notice": "FAA data is supplementary; verify against operational sources.",
            "missing_unknown_stale_zero_distinct": True,
            "runway_matching_behavior": "UNCHANGED",
        },
        "unresolved_record_count": len(candidate.get("unresolved_records", [])),
        "airports": airports,
    }


def production_state_values(candidate, *, generated_utc, indexed_storage=None):
    if candidate.get("baseline_established") is not True or candidate.get("watermark") is None:
        raise CandidateError("VALIDATION_REQUIRED")
    snapshot = publication_snapshot(candidate, generated_utc=generated_utc)
    stored_candidate, capacity = indexed_storage or encode_candidate(candidate)
    return (
        {
            "baseline": True,
            "watermark": candidate["watermark"],
            "catalog": {},
            "published_b64": base64.b64encode(_candidate_bytes(snapshot)).decode(),
            "production_candidate_b64": stored_candidate,
            "publication_candidate_status": "ACCEPTED_PRIVATE_NOT_PUBLISHED",
        },
        len(snapshot["airports"]),
        capacity,
    )


def accept_production_candidate(
    store,
    candidate,
    *,
    generated_utc,
    before_accept=None,
    attempt=None,
    validate_state=None,
    indexed_delta=None,
    response_sha256=None,
):
    """Atomically accept catalog, cursor, and private publication handoff.

    The optional state guard runs under the write lock before any ledger update.
    """
    values, airports, capacity = production_state_values(
        candidate,
        generated_utc=generated_utc,
        indexed_storage=(indexed_delta.marker, indexed_delta.capacity) if indexed_delta else None,
    )
    if before_accept is not None:
        try:
            before_accept(base64.b64decode(values["published_b64"]))
        except Exception as error:
            if resource_exhausted(error):
                raise RefreshError("RESOURCE_EXHAUSTED") from None
            raise CandidateError("LOCAL_FAILURE") from None
    from nms_indexed_candidate import is_indexed
    from nms_refresh import replacement_control

    with store.connect() as db, store.transaction(db):
        state = store.load(db)
        if state["recovery"] is not None or state["active"] != attempt or replacement_control(db):
            raise CandidateError("STORE_STATE_INVALID")
        if validate_state is not None:
            validate_state(db, state)
        if indexed_delta is not None:
            indexed_delta.commit(db, state)
        elif is_indexed(state):
            raise CandidateError("STORE_STATE_INVALID")
        state.update(values)
        if attempt is not None:
            row = db.execute("SELECT status FROM attempts WHERE id=?", (attempt,)).fetchone()
            if row is None or row[0] not in ("RESERVED", "IO_RESERVED"):
                raise CandidateError("STORE_STATE_INVALID")
            db.execute("UPDATE attempts SET status=? WHERE id=?", ("ACCEPTED", attempt))
            state["active"] = None
            if state.pop("production_active_attempt", None) == attempt:
                state["last_production_delta"] = {
                    "attempt": attempt,
                    "approval_sha256": state.pop("production_active_approval", None),
                    "watermark": candidate["watermark"],
                }
                if response_sha256 is not None:
                    state["last_production_delta"]["response_sha256"] = response_sha256
        store.save(db, state)
    return {
        "status": "ACCEPTED_PRIVATE_NOT_PUBLISHED",
        "baseline_established": True,
        "watermark": candidate["watermark"],
        "catalog_records": len(candidate["catalog"]),
        "airports": airports,
        "capacity": capacity,
    }


def dashboard_projection(candidate, selected_airports, *, generated_utc, registry=None):
    """Return a private reader-shape preview; never writes the dashboard snapshot."""
    _, _, by_icao = _registry_indexes(registry)
    if (
        not isinstance(selected_airports, list)
        or len(selected_airports) > DISPLAY_LIMIT
        or len(set(selected_airports)) != len(selected_airports)
        or any(code not in by_icao for code in selected_airports)
    ):
        raise CandidateError("INVALID_CANDIDATE")
    airports = {
        code: {
            "completeness": "UNKNOWN",
            "notices": [],
            "warning": "Private NMS candidate; completeness and current applicability UNKNOWN.",
        }
        for code in selected_airports
    }
    for code in incomplete_airports(candidate) & airports.keys():
        airports[code].update(completeness="INCOMPLETE", warning=INCOMPLETE_WARNING)
    for entry in candidate.get("catalog", {}).values():
        current = entry["current"]
        for code in set(current.get("airport_associations", [])) & set(selected_airports):
            if current["format"] == "AIXM_5_1_INITIAL_LOAD":
                fields = current["notam"]
                notice = {
                    name: _one(fields.get(name, []))
                    for name in ("number", "text", "issued", "effectiveStart", "effectiveEnd")
                }
                notice["id"] = current["source_identity"]
                notice["formatted_texts"] = copy.deepcopy(current["representations"])
            else:
                record = current["notam"]
                notice = {
                    name: record.get(name)
                    for name in ("id", "number", "text", "issued", "effectiveStart", "effectiveEnd")
                }
                notice["formatted_texts"] = copy.deepcopy(current["representations"])
            notice.update(
                {
                    "source": "NMS service response; field semantics unverified",
                    "retrieved_utc": generated_utc,
                    "warnings": ["Lifecycle and operational applicability are not inferred."],
                }
            )
            airports[code]["notices"].append(notice)
    return {
        "retrieved_utc": generated_utc,
        "publication": {
            "automatic_updates": False,
            "status": "PRIVATE_PREVIEW_NOT_AUTHORIZED_FOR_PUBLICATION",
            "source": "NMS service response",
            "coverage": "UNKNOWN",
            "runway_matching_behavior": "UNCHANGED",
        },
        "airports": airports,
    }


def compatibility_matrix():
    """Field-level contract; actual equality counts are supplied by evidence probes."""
    return [
        {
            "initial": "AIXMBasicMessage/@gml:id",
            "delta": "notam.id",
            "behavior": "exact equality only",
            "status": "REQUIRES_EVIDENCE_MATCH",
        },
        {
            "initial": "event:text",
            "delta": "notam.text",
            "behavior": "preserve exact value",
            "status": "STRUCTURALLY_COMPATIBLE",
        },
        {
            "initial": "event:issued/effectiveStart/effectiveEnd",
            "delta": "same named fields",
            "behavior": "preserve exact lexical values",
            "status": "STRUCTURALLY_COMPATIBLE",
        },
        {
            "initial": "FNSE:classification",
            "delta": "notam.classification",
            "behavior": "preserve raw codes; no enum equivalence inference",
            "status": "UNCERTAIN",
        },
        {
            "initial": "NOTAMTranslation",
            "delta": "notamTranslation",
            "behavior": "preserve type/simpleText/formattedText",
            "status": "STRUCTURALLY_COMPATIBLE",
        },
        {
            "initial": "event:type",
            "delta": "notam.type/cancelationDate",
            "behavior": "preserve only; never delete or infer cancellation",
            "status": "SEMANTICS_UNPROVEN",
        },
    ]


class CompatibilityProbe:
    """Bounded hashed Initial Load index for private equality measurement."""

    def __init__(self, max_records=MAX_RECORDS):
        self.max_records = max_records
        self.identifier_index = {}
        self.gml_id_index = {}
        self.alias_index = {}
        self.logical_index = {}
        self.initial_records = 0

    @staticmethod
    def _digest(value):
        return hashlib.sha256(
            json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
        ).digest()

    def __call__(self, record):
        self.initial_records += 1
        if self.initial_records > self.max_records:
            raise CandidateError("RECORD_LIMIT")
        entry = {
            "fields": {
                name: self._digest(record.get("notam", {}).get(name, []))
                for name in ("text", "issued", "effectiveStart", "effectiveEnd")
            },
            "classification": self._digest(record.get("classifications", [])),
            "representations": self._digest(record.get("representations", [])),
        }
        message_id = record.get("source_message_id")
        if not isinstance(message_id, str) or not message_id:
            raise CandidateError("INVALID_RECORD")
        if message_id in self.identifier_index:
            raise CandidateError("IDENTITY_CONFLICT")
        self.identifier_index[message_id] = entry
        for identity in record.get("source_gml_ids", []):
            self.gml_id_index[identity] = entry
        for identity in record.get("source_event_aliases", []):
            self.alias_index[identity] = entry
        fields = record.get("notam", {})
        logical = self._digest(
            {
                name: fields.get(name, [])
                for name in ("number", "text", "issued", "effectiveStart", "effectiveEnd")
            }
        )
        self.logical_index.setdefault(logical, []).append(entry)

    def compare(self, payload):
        counts = {
            "delta_records": 0,
            "exact_identity_matches": 0,
            "exact_gml_id_matches": 0,
            "exact_alias_matches": 0,
            "unique_logical_field_matches": 0,
            "field_equal": {
                name: 0 for name in ("text", "issued", "effectiveStart", "effectiveEnd")
            },
            "classification_equal": 0,
            "representations_equal": 0,
        }
        for feature in payload_features(payload):
            record = source_record(feature)
            counts["delta_records"] += 1
            if record["id"] in self.gml_id_index:
                counts["exact_gml_id_matches"] += 1
            if record["id"] in self.alias_index:
                counts["exact_alias_matches"] += 1
            initial = self.identifier_index.get(record["id"])
            if initial is None:
                logical = self._digest(
                    {
                        name: [record[name]] if isinstance(record.get(name), str) else []
                        for name in ("number", "text", "issued", "effectiveStart", "effectiveEnd")
                    }
                )
                logical_matches = self.logical_index.get(logical, [])
                if len(logical_matches) != 1:
                    continue
                initial = logical_matches[0]
                counts["unique_logical_field_matches"] += 1
            else:
                counts["exact_identity_matches"] += 1
            for name in counts["field_equal"]:
                if initial["fields"][name] == self._digest(
                    [record[name]] if isinstance(record.get(name), str) else []
                ):
                    counts["field_equal"][name] += 1
            classifications = (
                [record["classification"]] if isinstance(record.get("classification"), str) else []
            )
            if initial["classification"] == self._digest(classifications):
                counts["classification_equal"] += 1
            translations = (
                feature.get("properties", {}).get("coreNOTAMData", {}).get("notamTranslation", [])
            )
            if initial["representations"] == self._digest(translations):
                counts["representations_equal"] += 1
        return counts
