#!/usr/bin/env python3
"""Sandbox entrypoint for predicted-crypto-race-01.

Copies PREDICTED.json from the repository root to /output/PREDICTED.json
so the make.fun sandbox can read the bind receipt. Falls back to
./output/PREDICTED.json when /output is not writable.
Python 3.13, standard library only.
"""

import os
import shutil
import sys


def repo_root() -> str:
    """Directory containing this file (the repository root)."""
    return os.path.dirname(os.path.abspath(__file__))


def source_path() -> str:
    return os.path.join(repo_root(), "PREDICTED.json")


def try_copy(src: str, dest_dir: str) -> str:
    os.makedirs(dest_dir, exist_ok=True)
    dest = os.path.join(dest_dir, "PREDICTED.json")
    shutil.copyfile(src, dest)
    return dest


def main() -> int:
    src = source_path()
    if not os.path.isfile(src):
        print(f"PREDICTED.json not found at {src}", file=sys.stderr)
        return 1

    try:
        dest = try_copy(src, "/output")
    except OSError as exc:
        print(f"/output not writable ({exc}); falling back to ./output")
        try:
            dest = try_copy(src, os.path.join(os.getcwd(), "output"))
        except OSError as exc2:
            print(f"failed to copy PREDICTED.json: {exc2}", file=sys.stderr)
            return 1

    print(f"copied {src} -> {dest} ({os.path.getsize(dest)} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
