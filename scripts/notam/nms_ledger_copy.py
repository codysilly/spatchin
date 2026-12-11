"""Protected SQLite online backup for offline NOTAM storage verification."""

import argparse
from contextlib import closing
import hashlib
import json
from pathlib import Path
import sqlite3
from time import monotonic

from capture_storage import StorageError, platform_storage
from nms_refresh import encode


COPY_MARKER = "offline-copy.json"


def file_digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def snapshot(source, destination, *, seconds=180):
    """Use SQLite locking and restart-on-change, without a long source read transaction."""
    storage = platform_storage()
    source, destination = Path(source), Path(destination)
    if (
        not source.is_absolute()
        or not destination.is_absolute()
        or source.resolve() in (destination.resolve(), *destination.resolve().parents)
    ):
        raise ValueError()
    db_name = "account.sqlite3"
    journal_name = db_name + "-journal"
    import_name = "import-status.json"
    for path in (source, source / db_name, source / journal_name):
        storage.validate_location(path)
        storage.verify_private(path)
    storage.create_attempt(destination)
    source_marker = source / import_name
    marker = None
    if source_marker.exists():
        storage.validate_location(source_marker)
        storage.verify_private(source_marker)
        marker = source_marker.read_bytes()
    for name in (db_name, journal_name):
        storage.private_write(destination / name, b"")
    deadline = monotonic() + seconds

    def progress(_status, _remaining, _total):
        if monotonic() >= deadline:
            raise TimeoutError()

    with (
        closing(
            sqlite3.connect((source / db_name).as_uri() + "?mode=ro", uri=True, timeout=0.1)
        ) as reader,
        closing(sqlite3.connect((destination / db_name).as_uri() + "?mode=rw", uri=True)) as writer,
    ):
        writer.execute("PRAGMA journal_mode=PERSIST")
        writer.execute("PRAGMA synchronous=EXTRA")
        reader.backup(writer, pages=256, sleep=0.05, progress=progress)
        if writer.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            raise ValueError()
    current_marker = source_marker.read_bytes() if source_marker.exists() else None
    if current_marker != marker:
        raise ValueError()
    if marker is not None:
        storage.private_write(destination / import_name, marker)
    for name in (db_name, journal_name):
        storage.verify_private(destination / name)
    result = {"schema": 1, "database_sha256": file_digest(destination / db_name)}
    storage.private_write(destination / COPY_MARKER, encode(result))
    return {
        "status": "PROTECTED_SQLITE_COPY",
        "database_bytes": (destination / db_name).stat().st_size,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(snapshot(args.source, args.destination)))
    except (OSError, ValueError, sqlite3.Error, StorageError):
        parser.exit(1, "Protected SQLite copy failed. Keep the incomplete copy isolated.\n")


if __name__ == "__main__":
    main()
