#!/usr/bin/env python3
"""Online SQLite backup for the D-drive daily batch (plan v5 section 4.7).

Source is opened read-only (``mode=ro``); no checkpoint or journal change is made
on the source. The copy is written to ``<dest>.tmp`` in the destination directory,
normalised to ``journal_mode=DELETE``, re-opened read-only for ``quick_check`` and
baseline counts, and only then renamed to the final name. An existing final file
is never overwritten. The parent process enforces the per-database hard deadline
(Job object); this script cleans its own temp files on any failure it can see.

Exit codes: 0 ok, 1 failed, 3 refused (destination exists / same file / bad args).
Prints one JSON object on stdout. Never prints row contents.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import pathlib
import sqlite3
import sys
import time

SIDE_SUFFIXES = ("-wal", "-shm", "-journal")


def _quote(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _cleanup(tmp: pathlib.Path) -> None:
    for p in [tmp] + [tmp.with_name(tmp.name + s) for s in SIDE_SUFFIXES]:
        try:
            p.unlink()
        except FileNotFoundError:
            pass


def _sha256(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _ro_uri(path: pathlib.Path) -> str:
    return path.resolve().as_uri() + "?mode=ro"


def probe(source: pathlib.Path, table: str) -> int:
    try:
        con = sqlite3.connect(_ro_uri(source), uri=True, timeout=30)
        try:
            row = con.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)
            ).fetchone()
        finally:
            con.close()
    except sqlite3.Error as exc:
        print(json.dumps({"status": "error", "error": type(exc).__name__}))
        return 2
    print(json.dumps({"status": "ok", "has_table": bool(row)}))
    return 0 if row else 1


def baseline(path: pathlib.Path) -> dict:
    con = sqlite3.connect(_ro_uri(path), uri=True)
    try:
        qc = con.execute("PRAGMA quick_check").fetchone()[0]
        tables = [
            r[0]
            for r in con.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
            )
        ]
        counts, max_rowid = {}, {}
        for t in tables:
            try:
                counts[t] = con.execute(f"SELECT count(*) FROM {_quote(t)}").fetchone()[0]
            except sqlite3.Error:
                counts[t] = None
            try:
                max_rowid[t] = con.execute(f"SELECT max(rowid) FROM {_quote(t)}").fetchone()[0]
            except sqlite3.Error:
                max_rowid[t] = None  # WITHOUT ROWID or virtual table
        journal = con.execute("PRAGMA journal_mode").fetchone()[0]
    finally:
        con.close()
    return {"quick_check": qc, "journal_mode": journal, "tables": counts, "max_rowid": max_rowid}


def backup(source: pathlib.Path, dest: pathlib.Path, pages: int, busy_timeout: float = 30.0) -> int:
    started = time.time()
    try:
        source = source.resolve(strict=True)
    except FileNotFoundError:
        print(json.dumps({"status": "failed", "error": "source_missing"}))
        return 1
    dest = dest.absolute()
    if dest.exists():
        print(json.dumps({"status": "refused", "error": "destination_exists"}))
        return 3
    if not dest.parent.is_dir():
        print(json.dumps({"status": "refused", "error": "destination_dir_missing"}))
        return 3
    tmp = dest.with_name(dest.name + ".tmp")
    _cleanup(tmp)
    sleep_ms = int(os.environ.get("BNB_SQLITE_TEST_SLEEP_MS", "0") or "0")  # test hook for the deadline test

    def progress(status, remaining, total):  # noqa: ARG001
        if sleep_ms:
            time.sleep(sleep_ms / 1000.0)

    src = dst = None
    try:
        src = sqlite3.connect(_ro_uri(source), uri=True, timeout=busy_timeout)
        # Fail fast on a locked source: Connection.backup() itself retries BUSY without limit,
        # so a read probe bounded by busy_timeout runs first (the parent Job deadline is the backstop).
        src.execute("SELECT count(*) FROM sqlite_master").fetchone()
        dst = sqlite3.connect(str(tmp))
        if os.path.samefile(str(source), str(tmp)):
            raise PermissionError("same_file")
        src.backup(dst, pages=pages, progress=progress)
        dst.execute("PRAGMA journal_mode=DELETE").fetchone()
        dst.commit()
        dst.close()
        dst = None
        src.close()
        src = None
        base = baseline(tmp)
        sides = [s for s in SIDE_SUFFIXES if tmp.with_name(tmp.name + s).exists()]
        if base["quick_check"] != "ok":
            raise RuntimeError("quick_check_failed")
        if sides:
            raise RuntimeError("side_files_present")
        digest = _sha256(tmp)
        os.rename(str(tmp), str(dest))  # fails if dest appeared meanwhile; never overwrites
    except PermissionError as exc:
        _close(src, dst)
        _cleanup(tmp)
        print(json.dumps({"status": "refused", "error": str(exc) or type(exc).__name__}))
        return 3
    except (sqlite3.Error, OSError, RuntimeError) as exc:
        _close(src, dst)
        _cleanup(tmp)
        err = str(exc) if isinstance(exc, RuntimeError) else type(exc).__name__
        print(json.dumps({"status": "failed", "error": err}))
        return 1
    print(
        json.dumps(
            {
                "status": "ok",
                "dest": dest.name,
                "bytes": dest.stat().st_size,
                "sha256": digest,
                "seconds": round(time.time() - started, 2),
                "baseline": base,
            }
        )
    )
    return 0


def _close(*cons) -> None:
    for c in cons:
        if c is not None:
            try:
                c.close()
            except sqlite3.Error:
                pass


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("backup")
    b.add_argument("--source", type=pathlib.Path, required=True)
    b.add_argument("--dest", type=pathlib.Path, required=True)
    b.add_argument("--pages", type=int, default=256)
    b.add_argument("--busy-timeout", type=float, default=30.0)
    p = sub.add_parser("probe")
    p.add_argument("--source", type=pathlib.Path, required=True)
    p.add_argument("--table", required=True)
    args = parser.parse_args(argv)
    if args.cmd == "probe":
        return probe(args.source, args.table)
    return backup(args.source, args.dest, args.pages, args.busy_timeout)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
