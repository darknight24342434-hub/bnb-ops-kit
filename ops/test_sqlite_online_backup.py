"""Offline tests for ops/backup/sqlite_online_backup.py (plan v5 4.7)."""
from __future__ import annotations

import json
import os
import pathlib
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest

SCRIPT = pathlib.Path(__file__).resolve().parent / "sqlite_online_backup.py"


def run(*args, env=None):
    p = subprocess.run([sys.executable, "-I", str(SCRIPT), *args], capture_output=True, text=True, env=env, timeout=120)
    out = p.stdout.strip().splitlines()
    return p.returncode, (json.loads(out[-1]) if out else {})


def make_wal_db(path: pathlib.Path, rows: int = 2000) -> None:
    con = sqlite3.connect(path)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("CREATE TABLE there_inbox(id INTEGER PRIMARY KEY, body TEXT)")
    con.executemany("INSERT INTO there_inbox(body) VALUES (?)", [("x" * 400,)] * rows)
    con.commit()
    con.close()


def side_state(path: pathlib.Path):
    out = {}
    for sfx in ("", "-wal", "-shm"):
        p = pathlib.Path(str(path) + sfx)
        out[sfx] = (p.stat().st_size, p.stat().st_mtime_ns) if p.exists() else None
    return out


class SqliteOnlineBackupTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.d = pathlib.Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_static_wal_source_unchanged_and_dest_normalised(self):
        src = self.d / "src.sqlite"
        make_wal_db(src)
        holder = sqlite3.connect(src)  # keep WAL/SHM present like a live server
        holder.execute("SELECT 1").fetchone()
        before = side_state(src)
        code, res = run("backup", "--source", str(src), "--dest", str(self.d / "out.sqlite"))
        self.assertEqual(code, 0, res)
        self.assertEqual(before, side_state(src))
        self.assertEqual(res["baseline"]["quick_check"], "ok")
        self.assertEqual(res["baseline"]["journal_mode"], "delete")
        self.assertEqual(res["baseline"]["tables"]["there_inbox"], 2000)
        for sfx in ("-wal", "-shm", "-journal"):
            self.assertFalse(pathlib.Path(str(self.d / "out.sqlite") + sfx).exists())
        self.assertFalse((self.d / "out.sqlite.tmp").exists())
        holder.close()

    def test_live_writer_during_backup_gives_consistent_copy(self):
        src = self.d / "live.sqlite"
        make_wal_db(src, rows=3000)
        stop = threading.Event()

        def writer():
            con = sqlite3.connect(src, timeout=30)
            while not stop.is_set():
                con.execute("INSERT INTO there_inbox(body) VALUES ('w')")
                con.commit()
            con.close()

        t = threading.Thread(target=writer)
        t.start()
        try:
            code, res = run("backup", "--source", str(src), "--dest", str(self.d / "live_out.sqlite"), "--pages", "16")
        finally:
            stop.set()
            t.join()
        self.assertEqual(code, 0, res)
        con = sqlite3.connect(f"file:{self.d / 'live_out.sqlite'}?mode=ro", uri=True)
        n, mx = con.execute("SELECT count(*), max(rowid) FROM there_inbox").fetchone()
        con.close()
        # Baseline is taken from the finished copy, so it must describe exactly that copy.
        self.assertEqual(n, res["baseline"]["tables"]["there_inbox"])
        self.assertEqual(mx, res["baseline"]["max_rowid"]["there_inbox"])
        self.assertGreaterEqual(n, 3000)

    def test_busy_exclusive_lock_fails_cleanly(self):
        src = self.d / "busy.sqlite"
        con = sqlite3.connect(src)
        con.execute("CREATE TABLE t(id)")
        con.commit()
        con.execute("PRAGMA locking_mode=EXCLUSIVE")
        con.execute("BEGIN EXCLUSIVE")
        con.execute("INSERT INTO t VALUES (1)")
        t0 = time.time()
        code, res = run("backup", "--source", str(src), "--dest", str(self.d / "busy_out.sqlite"), "--busy-timeout", "1")
        elapsed = time.time() - t0
        con.rollback()
        con.close()
        self.assertEqual(code, 1, res)
        self.assertLess(elapsed, 30)
        self.assertFalse((self.d / "busy_out.sqlite").exists())
        self.assertFalse((self.d / "busy_out.sqlite.tmp").exists())

    def test_existing_destination_is_never_overwritten(self):
        src = self.d / "a.sqlite"
        make_wal_db(src, rows=10)
        dest = self.d / "done.sqlite"
        dest.write_bytes(b"previous success")
        code, res = run("backup", "--source", str(src), "--dest", str(dest))
        self.assertEqual(code, 3)
        self.assertEqual(res["error"], "destination_exists")
        self.assertEqual(dest.read_bytes(), b"previous success")

    def test_hardlinked_destination_refused(self):
        src = self.d / "h.sqlite"
        make_wal_db(src, rows=10)
        os.link(src, self.d / "h_out.sqlite.tmp")
        code, res = run("backup", "--source", str(src), "--dest", str(self.d / "h_out.sqlite"))
        # The stale .tmp (a hard link to the source) is removed, never written through.
        self.assertIn(code, (0, 3))
        con = sqlite3.connect(f"file:{src}?mode=ro", uri=True)
        self.assertEqual(con.execute("SELECT count(*) FROM there_inbox").fetchone()[0], 10)
        self.assertEqual(con.execute("PRAGMA journal_mode").fetchone()[0], "wal")
        con.close()

    def test_interrupted_publish_leaves_no_success_artifact(self):
        src = self.d / "slow.sqlite"
        make_wal_db(src, rows=6000)
        env = dict(os.environ, BNB_SQLITE_TEST_SLEEP_MS="400")
        p = subprocess.Popen([sys.executable, "-I", str(SCRIPT), "backup", "--source", str(src), "--dest", str(self.d / "slow_out.sqlite"), "--pages", "8"], env=env)
        time.sleep(1.5)
        p.kill()
        p.wait()
        self.assertFalse((self.d / "slow_out.sqlite").exists())
        # A leftover .tmp is never the published name; the next run removes it first.
        code, res = run("backup", "--source", str(src), "--dest", str(self.d / "slow_out.sqlite"))
        self.assertEqual(code, 0, res)
        self.assertFalse((self.d / "slow_out.sqlite.tmp").exists())

    def test_probe(self):
        src = self.d / "p.sqlite"
        make_wal_db(src, rows=1)
        self.assertEqual(run("probe", "--source", str(src), "--table", "there_inbox")[0], 0)
        self.assertEqual(run("probe", "--source", str(src), "--table", "nope")[0], 1)


if __name__ == "__main__":
    unittest.main(verbosity=1)
