"""Migrate a sealed offline SQLite copy to indexed NOTAM candidate storage."""

import argparse
from contextlib import closing
import hashlib
from itertools import zip_longest
import json
from pathlib import Path
import shutil
import sqlite3

from capture_storage import StorageError, platform_storage
from nms_candidate_storage import CandidateError
from nms_engine import accepted_candidate_with_capacity
from nms_indexed_candidate import COLLECTIONS, IndexedCandidate, import_candidate, is_indexed
from nms_ledger_copy import COPY_MARKER, file_digest
from nms_refresh import Store, encode, replacement_control
from nms_refresh_contract import RefreshError


def copy_store(root):
    root = Path(root)
    storage = platform_storage()
    for path in (root, root / COPY_MARKER, root / "account.sqlite3"):
        storage.validate_location(path)
        storage.verify_private(path)
    with (root / COPY_MARKER).open("rb") as stream:
        seal = json.loads(stream.read(4096))
    if seal.get("schema") != 1 or not isinstance(seal.get("database_sha256"), str):
        raise ValueError()
    with closing(sqlite3.connect((root / "account.sqlite3").as_uri() + "?mode=ro", uri=True)) as db:
        (account,) = db.execute("SELECT json_extract(document,'$.account') FROM state").fetchone()
    return Store(root, account=account, storage=storage), seal


def verify_reconstruction(candidate, indexed):
    if list(indexed.metadata) != list(candidate):
        raise RefreshError("HISTORY_OR_STORAGE_UNAVAILABLE")
    for key, value in candidate.items():
        if key not in COLLECTIONS and encode(value) != encode(indexed.metadata[key]):
            raise RefreshError("HISTORY_OR_STORAGE_UNAVAILABLE")
    sizes = {}
    missing = object()
    for name, entries in indexed.collections():
        original = candidate[name]
        expected = original.items() if isinstance(original, dict) else original
        size = 0
        for left, right in zip_longest(expected, entries, fillvalue=missing):
            if left is missing or right is missing:
                raise RefreshError("HISTORY_OR_STORAGE_UNAVAILABLE")
            raw = encode(left)
            if raw != encode(right):
                raise RefreshError("HISTORY_OR_STORAGE_UNAVAILABLE")
            size += len(raw)
        sizes[name] = size
    return sizes


def migrate(store, seal, *, before_commit=None):
    """Keep accounting, raw responses, private handoff and recovery state in place."""
    path = store.root / "account.sqlite3"
    with store.review_connect() as db:
        db.execute("BEGIN")
        state = store.load(db)
        if is_indexed(state):
            IndexedCandidate(db, state)
            return {"status": "ALREADY_MIGRATED"}
    if seal["database_sha256"] != file_digest(path):
        raise RefreshError("HISTORY_OR_STORAGE_UNAVAILABLE")
    if shutil.disk_usage(store.root).free < 2 * path.stat().st_size:
        raise RefreshError("PRIVATE_STORAGE_CAPACITY_UNAVAILABLE")
    with store.connect() as db, store.transaction(db):
        current = store.load(db)
        if current != state or state["active"] is not None or replacement_control(db):
            raise RefreshError("RECOVERY_REQUIRED")
        legacy, capacity = accepted_candidate_with_capacity(state)
        # Bind the import to the exact legacy bytes without copying the input into the index.
        original = hashlib.sha256(state["production_candidate_b64"].encode()).hexdigest()
        state["production_candidate_b64"] = import_candidate(db, legacy, original)
        # Older envelopes also store the same catalog in the outer state document.
        state["catalog"] = {}
        indexed = IndexedCandidate(db, state)
        composition = verify_reconstruction(legacy, indexed)
        store.save(db, state)
        if before_commit is not None:
            before_commit(db)
        return {
            "status": "MIGRATED_OFFLINE_COPY",
            "legacy_capacity": capacity,
            "indexed_capacity": indexed.capacity,
            "reconstructed_collection_bytes": composition,
            "catalog_records": indexed.counts[0],
            "unresolved_records": indexed.counts[1],
            "quarantined_identities": indexed.counts[2],
            "accounted_attempts": state["attempt_count"],
            "accounted_calls": state["call_count"],
            "retained_responses": state["response_count"],
            "watermark": state["watermark"],
        }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sealed_copy", type=Path)
    args = parser.parse_args()
    try:
        store, seal = copy_store(args.sealed_copy)
        print(json.dumps(migrate(store, seal)))
    except (OSError, ValueError, sqlite3.Error, StorageError, CandidateError, RefreshError):
        parser.exit(1, "Offline candidate migration failed. Keep the protected copy for review.\n")


if __name__ == "__main__":
    main()
