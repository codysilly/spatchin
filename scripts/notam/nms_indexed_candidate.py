"""Private, indexed candidate generations in the account ledger transaction."""

from collections.abc import Mapping
import hashlib
import json
import re
import zlib

from nms_candidate_storage import (
    CandidateError,
    MAX_DELTA_CANDIDATE_BYTES,
    _capacity,
    _pack_record,
    _unpack_record,
)
from nms_refresh import encode, payload_features, source_record
from nms_refresh_contract import RefreshError, instant, stamp


PREFIX = "indexed-v1:"
COLLECTIONS = (
    "catalog",
    "unresolved_records",
    "revision_quarantine",
    "unresolved_revision_conflicts",
)
TABLES = ("nms_generation", "nms_record", "nms_catalog", "nms_quarantine", "nms_history")
SCHEMA = (
    """CREATE TABLE IF NOT EXISTS nms_generation (
       generation TEXT PRIMARY KEY, marker TEXT NOT NULL, metadata TEXT NOT NULL,
       write_bytes INTEGER NOT NULL, catalog_count INTEGER NOT NULL,
       unresolved_count INTEGER NOT NULL, quarantine_count INTEGER NOT NULL)""",
    """CREATE TABLE IF NOT EXISTS nms_record (
       digest TEXT PRIMARY KEY, body BLOB NOT NULL)""",
    """CREATE TABLE IF NOT EXISTS nms_catalog (
       position INTEGER PRIMARY KEY, generation TEXT NOT NULL, identity TEXT NOT NULL,
       active INTEGER NOT NULL, details TEXT NOT NULL, current TEXT NOT NULL,
       UNIQUE (generation, identity))""",
    """CREATE INDEX IF NOT EXISTS nms_catalog_active
       ON nms_catalog (generation, active, position)""",
    """CREATE TABLE IF NOT EXISTS nms_quarantine (
       position INTEGER PRIMARY KEY, generation TEXT NOT NULL, identity TEXT NOT NULL,
       details TEXT NOT NULL, UNIQUE (generation, identity))""",
    """CREATE TABLE IF NOT EXISTS nms_history (
       position INTEGER PRIMARY KEY, generation TEXT NOT NULL, kind TEXT NOT NULL,
       identity TEXT NOT NULL, revision TEXT, details TEXT, digest TEXT NOT NULL,
       prior TEXT, fingerprint TEXT)""",
    """CREATE INDEX IF NOT EXISTS nms_history_identity
       ON nms_history (generation, kind, identity, position)""",
    """CREATE INDEX IF NOT EXISTS nms_history_order
       ON nms_history (generation, kind, position)""",
    """CREATE INDEX IF NOT EXISTS nms_history_revision
       ON nms_history (generation, kind, identity, revision, position)
       WHERE revision IS NOT NULL""",
    """CREATE INDEX IF NOT EXISTS nms_history_fingerprint
       ON nms_history (generation, identity, fingerprint) WHERE fingerprint IS NOT NULL""",
    """CREATE INDEX IF NOT EXISTS nms_response_stage_time ON responses (stage, at)""",
)


def is_indexed(state):
    value = state.get("production_candidate_b64")
    return isinstance(value, str) and value.startswith(PREFIX)


def _fingerprint(key):
    return hashlib.sha256(key.encode()).hexdigest()


def _revision(record):
    updated = record.get("last_updated")
    if isinstance(updated, list) and len(updated) == 1:
        try:
            return stamp(instant(updated[0]))
        except RefreshError:
            pass
    return None


def _placeholders(value, names):
    return {key: None if key in names else item for key, item in value.items()}


def _aggregate(candidate):
    return [
        len(candidate["catalog"]),
        len(candidate["unresolved_records"]),
        len(candidate.get("revision_quarantine", {})),
    ]


def _record_bytes(body, digest, limit):
    try:
        inflater = zlib.decompressobj()
        raw = inflater.decompress(body, limit + 1)
        if (
            len(raw) > limit
            or not inflater.eof
            or inflater.unused_data
            or inflater.unconsumed_tail
            or hashlib.sha256(raw).hexdigest() != digest
        ):
            raise ValueError()
        return raw
    except (TypeError, ValueError, zlib.error):
        raise CandidateError("STORE_STATE_INVALID") from None


class Writer:
    """The same ordered row writes define the reviewed digest and the committed change."""

    def __init__(self, generation, previous, db=None, *, limit=None):
        self.generation = generation
        self.hash = hashlib.sha256(encode(previous))
        self.db = db
        self.limit = limit
        self.size = 0
        self.records = set()

    def charge(self, raw):
        self.size += len(raw)
        if self.limit is not None and self.size > self.limit:
            raise CandidateError("OUTPUT_LIMIT")
        self.hash.update(len(raw).to_bytes(8, "big"))
        self.hash.update(raw)

    def row(self, sql, *values):
        self.charge(encode([sql, values]))
        if self.db is not None:
            self.db.execute(sql, (self.generation, *values))

    def record(self, record):
        raw = encode(_pack_record(record))
        digest = hashlib.sha256(raw).hexdigest()
        if digest not in self.records:
            self.charge(raw)
            if self.db is not None:
                row = self.db.execute(
                    "SELECT body FROM nms_record WHERE digest=?", (digest,)
                ).fetchone()
                if row is None:
                    self.db.execute(
                        "INSERT INTO nms_record VALUES (?,?)", (digest, zlib.compress(raw, 1))
                    )
                elif _record_bytes(row[0], digest, len(raw)) != raw:
                    raise CandidateError("STORE_STATE_INVALID")
            # The one-time import need not retain a set proportional to history.
            if self.limit is not None:
                self.records.add(digest)
        return digest

    def history(self, kind, record, *, details=None, prior=None, fingerprint=None):
        self.row(
            "INSERT INTO nms_history(generation,kind,identity,revision,details,digest,prior,"
            "fingerprint) VALUES (?,?,?,?,?,?,?,?)",
            kind,
            record["source_identity"],
            _revision(record) if kind in ("unresolved", "conflict") else None,
            encode(details).decode() if details is not None else None,
            self.record(record),
            self.record(prior) if prior is not None else None,
            fingerprint,
        )

    def catalog(self, identity, entry, *, active=True):
        self.row(
            "INSERT INTO nms_catalog(generation,identity,active,details,current) VALUES (?,?,?,?,?)"
            " ON CONFLICT(generation,identity) DO UPDATE SET active=excluded.active,"
            " details=excluded.details,current=excluded.current",
            identity,
            int(active),
            encode(_placeholders(entry, ("current", "versions"))).decode(),
            self.record(entry["current"]),
        )
        for record in entry["versions"]:
            self.history("version", record)

    def quarantine(self, identity, entry, *, archived=False):
        from nms_baseline_candidate import _feature_key

        details = _placeholders(entry, ("observations", "prior_catalog_entry"))
        if archived and "prior_catalog_entry" not in details:
            details["prior_catalog_entry"] = None
        self.row(
            "INSERT INTO nms_quarantine(generation,identity,details) VALUES (?,?,?)"
            " ON CONFLICT(generation,identity) DO UPDATE SET details=excluded.details",
            identity,
            encode(details).decode(),
        )
        for item in entry["observations"]:
            original = item["record"]
            self.history(
                "observation",
                original,
                details=_placeholders(item, ("record",)),
                fingerprint=_fingerprint(_feature_key(original["original_feature"])),
            )

    def conflict(self, conflict):
        self.history(
            "conflict",
            conflict["incoming"],
            details=_placeholders(conflict, ("prior", "incoming")),
            prior=conflict.get("prior"),
        )

    def finish(self, candidate, counts):
        metadata = encode(_placeholders(candidate, COLLECTIONS)).decode()
        self.charge(encode([metadata, counts]))
        marker = PREFIX + self.generation + ":" + self.hash.hexdigest()
        if self.db is not None:
            self.db.execute(
                "INSERT INTO nms_generation VALUES (?,?,?,?,?,?,?)"
                " ON CONFLICT(generation) DO UPDATE SET marker=excluded.marker,"
                " metadata=excluded.metadata,write_bytes=excluded.write_bytes,"
                " catalog_count=excluded.catalog_count,unresolved_count=excluded.unresolved_count,"
                " quarantine_count=excluded.quarantine_count",
                (
                    self.generation,
                    marker,
                    metadata,
                    self.size if self.limit is not None else 0,
                    *counts,
                ),
            )
        return marker, _capacity(
            self.size if self.limit is not None else 0,
            len(marker),
            "indexed-v1",
            MAX_DELTA_CANDIDATE_BYTES,
        )


def import_candidate(db, candidate, previous):
    """Store one full baseline in a new generation inside the caller's transaction."""
    if not db.in_transaction:
        raise CandidateError("STORE_STATE_INVALID")
    for sql in SCHEMA:
        db.execute(sql)
    generation = hashlib.sha256(encode(previous)).hexdigest()
    if db.execute("SELECT 1 FROM nms_generation WHERE generation=?", (generation,)).fetchone():
        raise CandidateError("STORE_STATE_INVALID")
    writer = Writer(generation, previous, db)
    for identity, entry in candidate["catalog"].items():
        writer.catalog(identity, entry)
    for record in candidate["unresolved_records"]:
        writer.history("unresolved", record)
    for identity, entry in candidate.get("revision_quarantine", {}).items():
        if "prior_catalog_entry" in entry:
            if identity in candidate["catalog"]:
                raise CandidateError("STORE_STATE_INVALID")
            writer.catalog(identity, entry["prior_catalog_entry"], active=False)
        writer.quarantine(identity, entry)
    for conflict in candidate.get("unresolved_revision_conflicts", []):
        writer.conflict(conflict)
    return writer.finish(candidate, _aggregate(candidate))[0]


class IndexedCandidate:
    def __init__(self, db, state):
        self.db = db
        self.marker = state["production_candidate_b64"]
        if not re.fullmatch(PREFIX + "[0-9a-f]{64}:[0-9a-f]{64}", self.marker):
            raise CandidateError("STORE_STATE_INVALID")
        self.generation = self.marker.split(":")[1]
        row = db.execute(
            "SELECT metadata,write_bytes,catalog_count,unresolved_count,quarantine_count"
            " FROM nms_generation WHERE generation=? AND marker=?",
            (self.generation, self.marker),
        ).fetchone()
        if row is None:
            raise CandidateError("STORE_STATE_INVALID")
        metadata, size, *self.counts = row
        self.metadata = json.loads(metadata)
        if (
            state.get("baseline") is not True
            or state.get("catalog") != {}
            or self.metadata.get("schema") != 1
            or self.metadata.get("baseline_established") is not True
            or self.metadata.get("watermark") != state.get("watermark")
            or not {"catalog", "unresolved_records"} <= self.metadata.keys()
            or type(size) is not int
            or not 0 <= size <= MAX_DELTA_CANDIDATE_BYTES
            or any(type(count) is not int or count < 0 for count in self.counts)
            or (self.counts[2] and "revision_quarantine" not in self.metadata)
        ):
            raise CandidateError("STORE_STATE_INVALID")
        # SQLite's page checks cannot detect a missing logical row or a held identity
        # that also appears in the public catalog. Use the generation indexes.
        actual = db.execute(
            "SELECT (SELECT count(*) FROM nms_catalog WHERE generation=?1 AND active=1),"
            " (SELECT count(*) FROM nms_history WHERE generation=?1 AND kind='unresolved'),"
            " (SELECT count(*) FROM nms_quarantine WHERE generation=?1)",
            (self.generation,),
        ).fetchone()
        if (
            tuple(self.counts) != actual
            or db.execute(
                "SELECT 1 FROM nms_quarantine q LEFT JOIN nms_catalog c USING(generation,identity)"
                " WHERE q.generation=? AND (c.active=1 OR json_type(q.details,'$.airport_associations') IS NOT 'array'"
                " OR (c.active IS 0) != (json_type(q.details,'$.prior_catalog_entry') IS NOT NULL)"
                " OR (SELECT count(*) FROM nms_history h WHERE h.generation=q.generation"
                " AND h.identity=q.identity AND h.kind='observation') < 2) LIMIT 1",
                (self.generation,),
            ).fetchone()
        ):
            raise CandidateError("STORE_STATE_INVALID")
        self.capacity = _capacity(size, len(self.marker), "indexed-v1", MAX_DELTA_CANDIDATE_BYTES)

    def record(self, digest, identity=None):
        row = self.db.execute("SELECT body FROM nms_record WHERE digest=?", (digest,)).fetchone()
        if row is None:
            raise CandidateError("STORE_STATE_INVALID")
        try:
            raw = _record_bytes(row[0], digest, MAX_DELTA_CANDIDATE_BYTES)
            record = _unpack_record(json.loads(raw))
            if identity is not None and record["source_identity"] != identity:
                raise ValueError()
            return record
        except (KeyError, TypeError, ValueError, RefreshError):
            raise CandidateError("STORE_STATE_INVALID") from None

    def current(self, identity, *, versions=False, archived=False):
        row = self.db.execute(
            "SELECT details,current FROM nms_catalog WHERE generation=? AND identity=? AND active=?",
            (self.generation, identity, int(not archived)),
        ).fetchone()
        if row is None:
            return None
        details, digest = row
        return self.catalog_entry(identity, details, digest, versions=versions)

    def catalog_entry(self, identity, details, digest, *, versions):
        entry = json.loads(details)
        if entry["identity"] != identity:
            raise CandidateError("STORE_STATE_INVALID")
        entry["current"] = self.record(digest, identity)
        entry["versions"] = (
            [self.record(row[0], identity) for row in self.history("version", identity)]
            if versions
            else []
        )
        return entry

    def history(self, kind, identity=None):
        query = "SELECT digest,details,prior FROM nms_history WHERE generation=? AND kind=?"
        params = (self.generation, kind)
        if identity is not None:
            query += " AND identity=?"
            params += (identity,)
        return self.db.execute(query + " ORDER BY position", params)

    def observation_history(self, identity):
        params = (self.generation, identity)
        exists = (
            self.db.execute(
                "SELECT 1 FROM nms_history WHERE generation=? AND kind='observation' AND identity=? LIMIT 1",
                params,
            ).fetchone()
            is not None
        )

        def contains(key):
            return (
                self.db.execute(
                    "SELECT 1 FROM nms_history WHERE generation=? AND identity=? AND fingerprint=?",
                    (*params, _fingerprint(key)),
                ).fetchone()
                is not None
            )

        return exists, contains

    def quarantine(self, identity, details, *, observations):
        entry = json.loads(details)
        if observations:
            entry["observations"] = [
                {**json.loads(item), "record": self.record(digest, identity)}
                for digest, item, _ in self.history("observation", identity)
            ]
            if "prior_catalog_entry" in entry:
                entry["prior_catalog_entry"] = self.current(identity, versions=True, archived=True)
                if entry["prior_catalog_entry"] is None:
                    raise CandidateError("STORE_STATE_INVALID")
        else:
            entry["observations"] = []
        return entry

    def conflict(self, digest, details, prior):
        entry = json.loads(details)
        if "prior" in entry:
            entry["prior"] = self.record(prior)
        entry["incoming"] = self.record(digest)
        return entry

    def collections(self):
        """Read complete evidence in legacy order for explicit offline verification/export."""
        for name, sequence in (
            ("catalog", self.iter_catalog()),
            ("unresolved_records", self.iter_unresolved()),
            ("revision_quarantine", self.iter_quarantine()),
            ("unresolved_revision_conflicts", self.iter_conflicts()),
        ):
            if name in self.metadata:
                yield name, sequence

    def iter_catalog(self):
        for identity, details, digest in self.db.execute(
            "SELECT identity,details,current FROM nms_catalog WHERE generation=? AND active=1"
            " ORDER BY position",
            (self.generation,),
        ):
            yield identity, self.catalog_entry(identity, details, digest, versions=True)

    def iter_unresolved(self):
        for identity, digest in self.db.execute(
            "SELECT identity,digest FROM nms_history WHERE generation=? AND kind='unresolved' ORDER BY position",
            (self.generation,),
        ):
            yield self.record(digest, identity)

    def iter_quarantine(self):
        for identity, details in self.db.execute(
            "SELECT identity,details FROM nms_quarantine WHERE generation=? ORDER BY position",
            (self.generation,),
        ):
            yield identity, self.quarantine(identity, details, observations=True)

    def iter_conflicts(self):
        for row in self.history("conflict"):
            yield self.conflict(*row)

    def reconstruct(self):
        candidate = self.metadata.copy()
        for name, items in self.collections():
            candidate[name] = (
                dict(items) if name in ("catalog", "revision_quarantine") else list(items)
            )
        return candidate

    def summary(self):
        return {
            **self.metadata,
            "catalog": range(self.counts[0]),
            "unresolved_records": range(self.counts[1]),
            "revision_quarantine": range(self.counts[2]),
        }

    def projection(self, *, candidate=None, touched=(), counts=None):
        metadata = self.metadata if candidate is None else candidate
        changed = {} if candidate is None else candidate["catalog"]
        new_warnings = {} if candidate is None else candidate.get("revision_quarantine", {})
        # A valid SQLite file can still have a missing warning. Check the
        # retained literal locations without loading the original records.
        if (
            self.counts[2]
            and self.db.execute(
                """SELECT identity, airport.value FROM nms_history, json_each(details,'$.literal_airports') airport
               WHERE generation=?1 AND kind='observation'
               UNION
               SELECT identity, airport.value FROM nms_quarantine, json_each(details,'$.replacement_initials') initial,
                    json_each(initial.value,'$.record.airport_associations') airport
               WHERE generation=?1
               UNION
               SELECT identity, airport.key FROM nms_quarantine, json_each(details,'$.replacement_initials') initial,
                    json_each(initial.value,'$.record.association_evidence') airport
               WHERE generation=?1
               EXCEPT
               SELECT identity, airport.value FROM nms_quarantine, json_each(details,'$.airport_associations') airport
               WHERE generation=?1 LIMIT 1""",
                (self.generation,),
            ).fetchone()
        ):
            raise CandidateError("STORE_STATE_INVALID")
        warnings = {
            code
            for (code,) in self.db.execute(
                "SELECT DISTINCT airport.value FROM nms_quarantine AS held,"
                " json_each(held.details,'$.airport_associations') AS airport"
                " WHERE held.generation=?",
                (self.generation,),
            )
        }
        for entry in new_warnings.values():
            warnings.update(entry["airport_associations"])
        counts = self.counts if counts is None else counts
        return {
            **metadata,
            "catalog": ProjectionCatalog(self, changed, touched, counts[0]),
            "unresolved_records": range(counts[1]),
            "revision_quarantine": {"warnings": {"airport_associations": warnings}}
            if warnings
            else {},
        }

    def delta(self, payload, **options):
        from nms_baseline_candidate import MAX_RECORDS, reconcile_delta

        revisions = {}
        private_conflicts = (
            options.get("preserve_non_c070_conflicts")
            or options.get("preserve_unresolved_pairs") is not None
        )
        features = payload_features(payload)
        if len(features) > options.get("max_records", MAX_RECORDS):
            raise CandidateError("RECORD_LIMIT")
        for feature in features:
            try:
                source = source_record(feature)
                revision = stamp(instant(source["lastUpdated"])) if private_conflicts else None
                revisions.setdefault(source["id"], set()).add(revision)
            except (KeyError, RefreshError):
                raise CandidateError("INVALID_RECORD") from None

        catalog, quarantine, unresolved, conflicts = {}, {}, [], []
        for identity, stamps in revisions.items():
            held = self.db.execute(
                "SELECT details FROM nms_quarantine WHERE generation=? AND identity=?",
                (self.generation, identity),
            ).fetchone()
            if held is None:
                entry = self.current(identity)
                if entry is not None:
                    catalog[identity] = entry
            else:
                quarantine[identity] = self.quarantine(identity, held[0], observations=False)
            key = (self.generation, identity)
            latest = self.db.execute(
                "SELECT position,digest FROM nms_history WHERE generation=? AND kind='unresolved'"
                " AND identity=? ORDER BY position DESC LIMIT 1",
                key,
            ).fetchone()
            rows = dict([latest]) if latest else {}
            if private_conflicts:
                for revision in sorted(stamps):
                    rows.update(
                        self.db.execute(
                            "SELECT position,digest FROM nms_history WHERE generation=?"
                            " AND kind='unresolved' AND identity=? AND revision=?",
                            (*key, revision),
                        )
                    )
                    conflicts.extend(
                        self.db.execute(
                            "SELECT position,digest,details,prior FROM nms_history WHERE generation=?"
                            " AND kind='conflict' AND identity=? AND revision=?",
                            (*key, revision),
                        )
                    )
            unresolved.extend(self.record(digest, identity) for _, digest in sorted(rows.items()))

        prior = {**self.metadata, "catalog": catalog, "unresolved_records": unresolved}
        if quarantine or "revision_quarantine" in self.metadata:
            prior["revision_quarantine"] = quarantine
        if conflicts or "unresolved_revision_conflicts" in self.metadata:
            prior["unresolved_revision_conflicts"] = [
                self.conflict(*row[1:]) for row in sorted(conflicts)
            ]
        result = reconcile_delta(
            prior,
            payload,
            compact=True,
            indexed_history=self.observation_history,
            **options,
        )
        result["delta_candidate"]["audit"]["missing_prior_records_preserved"] += self.counts[
            0
        ] - len(catalog)
        return Delta(self, prior, result)


class Delta:
    def __init__(self, source, prior, result):
        self.previous, self.generation = source.marker, source.generation
        self.prior, self.result = prior, result
        self.catalog = result["catalog"]
        self.removed = prior["catalog"].keys() - self.catalog.keys()
        self.inserted = self.catalog.keys() - prior["catalog"].keys()
        self.unresolved = result["unresolved_records"][len(prior["unresolved_records"]) :]
        self.conflicts = result.get("unresolved_revision_conflicts", [])[
            len(prior.get("unresolved_revision_conflicts", [])) :
        ]
        self.held = result.get("revision_quarantine", {})
        self.counts = [
            source.counts[0] + len(self.inserted) - len(self.removed),
            source.counts[1] + len(self.unresolved),
            source.counts[2] + len(self.held.keys() - prior.get("revision_quarantine", {}).keys()),
        ]
        self.projection = source.projection(
            candidate=result,
            touched=prior["catalog"],
            counts=self.counts,
        )
        self.marker, self.capacity = self.write()

    def write(self, db=None):
        writer = Writer(self.generation, self.previous, db, limit=MAX_DELTA_CANDIDATE_BYTES)
        for identity, entry in self.catalog.items():
            if entry is not self.prior["catalog"].get(identity):
                writer.catalog(identity, entry)
        for identity in sorted(self.removed):
            writer.row(
                "UPDATE nms_catalog SET active=0 WHERE generation=? AND identity=?", identity
            )
        for record in self.unresolved:
            writer.history("unresolved", record)
        for identity, held in self.held.items():
            writer.quarantine(identity, held, archived=identity in self.removed)
        for conflict in self.conflicts:
            writer.conflict(conflict)
        return writer.finish(self.result, self.counts)

    def commit(self, db, state):
        if (
            not db.in_transaction
            or self.previous != state.get("production_candidate_b64")
            or db.execute(
                "SELECT marker FROM nms_generation WHERE generation=?", (self.generation,)
            ).fetchone()
            != (self.previous,)
        ):
            raise CandidateError("STORE_STATE_INVALID")
        if self.write(db)[0] != self.marker:
            raise CandidateError("STORE_STATE_INVALID")


class ProjectionCatalog(Mapping):
    """Stream current records in catalog order, with the uncommitted delta overlaid."""

    def __init__(self, source, changed, touched, count):
        self.source, self.changed, self.touched, self.count = source, changed, touched, count

    def __len__(self):
        return self.count

    def __iter__(self):
        return (identity for identity, _ in self.items())

    def __getitem__(self, identity):
        if identity in self.changed or identity in self.touched:
            return self.changed[identity]
        entry = self.source.current(identity)
        if entry is None:
            raise KeyError(identity)
        return entry

    def values(self):
        return (entry for _, entry in self.items())

    def items(self):
        existing = set()
        for identity, digest in self.source.db.execute(
            "SELECT identity,current FROM nms_catalog WHERE generation=? AND active=1 ORDER BY position",
            (self.source.generation,),
        ):
            if identity not in self.touched:
                yield identity, {"current": self.source.record(digest, identity)}
            elif identity in self.changed:
                existing.add(identity)
                yield identity, self.changed[identity]
        for identity, entry in self.changed.items():
            if identity not in existing:
                yield identity, entry
