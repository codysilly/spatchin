"""Process-lifetime ownership of a local SQLite collection database."""

import os

if os.name == "nt":
    import msvcrt
else:
    import fcntl


class CollectorBusy(RuntimeError):
    pass


class CollectorLock:
    def __init__(self, path):
        self.path = path.with_name(path.name + ".collector.lock")

    def __enter__(self):
        # Keep this inode in place. Removing an "old" lock can let two owners in.
        self.handle = self.path.open("a+b")
        try:
            if os.name == "nt":
                self.handle.seek(0)
                msvcrt.locking(self.handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                fcntl.flock(self.handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            self.handle.close()
            raise CollectorBusy(f"Cannot acquire exclusive ownership of {self.path.name}") from exc
        return self

    def __exit__(self, *_exc):
        self.handle.close()
