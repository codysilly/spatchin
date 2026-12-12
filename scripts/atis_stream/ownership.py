"""Process-lifetime ownership of a local SQLite collection database."""

import os
from contextlib import contextmanager
from pathlib import Path

if os.name == "nt":
    import ctypes
    import msvcrt
    from ctypes import wintypes
else:
    import fcntl


class CollectorBusy(RuntimeError):
    pass


class CollectorLock:
    def __init__(self, path, *, suffix=".collector.lock"):
        self.path = path.with_name(path.name + suffix)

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


@contextmanager
def designated_collector():
    """Fence the synthetic acquisition service across databases and Windows sessions."""
    if os.name != "nt":
        with CollectorLock(Path("/tmp/spatchin-spa98-synthetic")):
            yield
        return

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateMutexW.argtypes = (ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR)
    kernel.CreateMutexW.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
    handle = kernel.CreateMutexW(None, False, r"Global\Spatchin.SPA98.Synthetic.Acquisition")
    error = ctypes.get_last_error()
    if not handle:
        raise CollectorBusy(f"Cannot establish designated collector ownership ({error})")
    try:
        if error == 183:  # ERROR_ALREADY_EXISTS
            raise CollectorBusy("The designated synthetic collector is already running")
        yield
    finally:
        kernel.CloseHandle(handle)
