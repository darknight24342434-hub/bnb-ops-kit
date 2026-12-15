from __future__ import annotations

import argparse
import hashlib
import sys
from pathlib import Path


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Print SHA256 fingerprints for one to three knowledge-base files "
            "and exit non-zero when reachable files do not match."
        )
    )
    parser.add_argument(
        "paths",
        nargs="+",
        help="One to three file paths: master, local-node copy, cloud copy/export.",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    if not 1 <= len(args.paths) <= 3:
        print("ERROR: expected one to three paths", file=sys.stderr)
        return 2

    rows: list[tuple[str, Path, str | None]] = []
    missing: list[Path] = []
    for index, raw_path in enumerate(args.paths, start=1):
        path = Path(raw_path).expanduser()
        if path.is_file():
            rows.append((f"file{index}", path, sha256_file(path)))
        else:
            rows.append((f"file{index}", path, None))
            missing.append(path)

    print("knowledge_base_fingerprints")
    for label, path, digest in rows:
        if digest is None:
            print(f"{label}\tMISSING\t{path}")
        else:
            print(f"{label}\t{digest}\t{path}")

    reachable_hashes = {digest for _, _, digest in rows if digest is not None}
    if missing:
        print("RESULT\tINCOMPLETE: one or more paths are not reachable")
        return 2
    if len(reachable_hashes) == 1:
        print("RESULT\tMATCH")
        return 0

    print("RESULT\tMISMATCH")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
