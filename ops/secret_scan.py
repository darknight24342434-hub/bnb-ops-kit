#!/usr/bin/env python3
"""Pre-publish privacy and secret scanner for B&B Ops Hub repositories."""
from __future__ import annotations

import pathlib
import re
import sys

DEFAULT_PATTERNS = [
    "gh" + r"o_[A-Za-z0-9]{10,}",
    "gh" + r"p_[A-Za-z0-9]{10,}",
    r"\b" + "sk" + r"-[A-Za-z0-9]{16,}",
    "AI" + r"za[0-9A-Za-z\-_]{20,}",
    "-----BEGIN " + r"[A-Z ]+PRIVATE KEY-----",
    r"\b192\.168\.\d+\.\d+",
    r"\b100\.\d+\.\d+\.\d+",
    "C:\\\\" + r"Users\\[^\\\s]+",
    "/" + "Users" + r"/[^/\s\"']+",
]

SKIP_DIRS = {".git", "node_modules", "__pycache__", ".pytest_cache", ".venv", ".wrangler"}


def scan_paths(roots: list[str], extra_patterns: list[str] | None = None) -> tuple[int, int]:
    patterns = DEFAULT_PATTERNS + (extra_patterns or [])
    compiled = [(p, re.compile(p, re.I if p.isascii() else 0)) for p in patterns]
    files = 0
    hits = 0
    for root in roots:
        for f in sorted(pathlib.Path(root).rglob("*")):
            if not f.is_file() or any(part in SKIP_DIRS for part in f.parts):
                continue
            files += 1
            try:
                text = f.read_text(encoding="utf-8")
            except Exception:
                continue
            for line_no, line in enumerate(text.splitlines(), 1):
                for pat, rx in compiled:
                    if rx.search(line):
                        hits += 1
                        print(f"{f}:{line_no}: [{pat}] {line.strip()[:110]}")
    print(f"FILES {files} HITS {hits}")
    return files, hits


def main(argv: list[str] | None = None) -> int:
    args = argv if argv is not None else sys.argv[1:]
    if not args:
        args = ["."]
    _, hits = scan_paths(args)
    return 0 if hits == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
