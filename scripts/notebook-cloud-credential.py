#!/usr/bin/env python3
"""Accept the cloud tunnel's restricted runtime key in a local terminal only."""
import getpass
import os
from pathlib import Path
import sys


def main():
    if not sys.stdin.isatty():
        raise SystemExit("Run this helper in your terminal; never pass the key in a command or chat.")
    folder = Path(__file__).resolve().parent.parent / ".state" / "cloud-tunnel"
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    folder.chmod(0o700)
    destination = folder / "runtime.key"
    if destination.exists():
        raise SystemExit("A runtime key is already stored. Keep it for reuse; ask the setup assistant to check the connection.")
    print("Paste the restricted OpenAI runtime key here. It will not be displayed.")
    key = getpass.getpass("Runtime API key: ").strip()
    if not key.startswith("sk-") or len(key) < 24 or any(c.isspace() for c in key):
        raise SystemExit("That does not look like an OpenAI runtime key. Nothing was saved.")
    fd = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as output:
        output.write(key + "\n")
        output.flush()
        os.fsync(output.fileno())
    print("Key saved privately on this computer. It is excluded from notebook sync and recovery downloads.")


if __name__ == "__main__":
    try:
        main()
    except (EOFError, KeyboardInterrupt):
        raise SystemExit("Cancelled. No key was submitted to OpenAI.")
