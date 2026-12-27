"""Safe read-modify-write for the JSON records on the shared data volume.

The stores under ``screening/`` and ``applications/`` each hold a whole list in
one JSON file and rewrite it in full. Two things make that unsafe as soon as
more than one writer exists, and both are fixed here rather than in each store:

* **A shared temp name.** Writing through a fixed ``<name>.tmp`` means two
  writers open, truncate and rename the *same* scratch file: the second
  truncates the first's buffer, and whichever renames second gets
  ``FileNotFoundError`` because the source is already gone. Measured on this
  code before the fix: two threads writing 40 records each onto a 20-record
  file finished with 64 of the expected 100 records and 34 raised renames.
  ``atomic_write_text`` gives every write its own temp file in the destination
  directory, so concurrent writers cannot interfere.

* **An unguarded load-modify-write.** Even with per-writer temp files, two
  writers that both load the list, each append one record, and both write back
  leave only one of the two records. ``locked`` serialises the whole
  read-modify-write against an advisory lock on a sidecar file, so a writer
  that starts mid-cycle waits for the current one to finish.

The lock is ``fcntl.flock`` on a ``<name>.lock`` sidecar. It is advisory and
Linux-local, which is exactly the scope needed: every writer is a thread in the
``app`` container or a process sharing that bind mount. It is deliberately not
used for reads — a reader either sees the pre-rename file or the post-rename
one, never a partial write, because ``os.replace`` is atomic.
"""

from __future__ import annotations

import fcntl
import os
import tempfile
from contextlib import contextmanager
from pathlib import Path


def _umask() -> int:
    """The process umask. Readable only by temporarily setting it back."""
    current = os.umask(0)
    os.umask(current)
    return current


def _atomic_write(path: Path, data: str | bytes, mode: int | None = None) -> None:
    """Replace ``path`` with ``data`` via a unique temp file in the same directory."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp"
    )
    is_bytes = isinstance(data, bytes)
    try:
        open_kwargs: dict = {"encoding": "utf-8"} if not is_bytes else {}
        with os.fdopen(fd, "wb" if is_bytes else "w", **open_kwargs) as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        if mode is not None:
            os.chmod(tmp_name, mode)
        else:
            try:
                os.chmod(tmp_name, os.stat(path).st_mode & 0o7777)
            except FileNotFoundError:
                os.chmod(tmp_name, 0o644 & ~_umask())
        os.replace(tmp_name, path)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except FileNotFoundError:
            pass
        raise


def atomic_write_text(path: Path, text: str, mode: int | None = None) -> None:
    """Replace ``path`` with UTF-8 ``text`` atomically via a unique temp file."""
    _atomic_write(path, text, mode=mode)


def atomic_write_bytes(path: Path, data: bytes, mode: int | None = None) -> None:
    """Replace ``path`` with raw ``data`` atomically via a unique temp file."""
    _atomic_write(path, data, mode=mode)


@contextmanager
def locked(path: Path):
    """Hold an exclusive advisory lock covering ``path`` for the block's duration.

    Wrap the *whole* load-modify-write, not just the write: the point is that no
    other writer may load the list between this caller's load and its write, or
    that caller's changes are silently dropped.

    The lock lives on a ``<name>.lock`` sidecar rather than on the data file
    itself, so it is never destroyed by the ``os.replace`` that swaps the data
    file underneath it.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = path.with_name(path.name + ".lock")
    handle = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o644)
    try:
        fcntl.flock(handle, fcntl.LOCK_EX)
        yield
    finally:
        # Released implicitly by the close, but unlocking first keeps the
        # ordering explicit for anyone reading this.
        try:
            fcntl.flock(handle, fcntl.LOCK_UN)
        finally:
            os.close(handle)
