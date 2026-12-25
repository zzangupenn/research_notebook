#!/usr/bin/env python3
"""Keep the notebook's existing native tunnel runtime available on this host."""
import argparse
import json
from pathlib import Path
import re
import subprocess
import sys


ROOT = Path(__file__).resolve().parent.parent
STATE = ROOT / ".state" / "cloud-tunnel"
CLIENT = Path.home() / ".local" / "bin" / "tunnel-client"
ALIAS = "research-notebook"


def invoke(*arguments):
    result = subprocess.run([str(CLIENT), *arguments, "--json"], capture_output=True, text=True, timeout=45)
    try:
        data = json.loads(result.stdout)
    except ValueError:
        raise RuntimeError("The tunnel client returned no status. Inspect its local runtime log.")
    if result.returncode:
        raise RuntimeError("The tunnel client reported a failure. Inspect its local runtime log.")
    return data


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Report local status without starting or changing anything")
    options = parser.parse_args()
    current = invoke("runtimes", "status", ALIAS)
    if not current.get("process_running") and not options.check:
        tunnel_id = (STATE / "tunnel-id").read_text().strip()
        if not re.fullmatch(r"tunnel_(?:[a-z0-9]{4}_)?[a-z0-9]{32}", tunnel_id):
            raise RuntimeError("The saved tunnel identity needs review.")
        if not (STATE / "router.json").is_file() or not (STATE / "runtime.key").is_file():
            raise RuntimeError("The local cloud router configuration or saved tunnel credential is missing.")
        invoke("runtimes", "connect", "--alias", ALIAS, "--profile", ALIAS,
               "--profile-dir", str(STATE / "profiles"), "--tunnel-id", tunnel_id,
               "--runtime-api-key", "file:" + str(STATE / "runtime.key"), "--mcp-server-url", "http://127.0.0.1:4178/mcp")
        current = invoke("runtimes", "status", ALIAS)
    report = {key: current.get(key) for key in ("alias", "process_running", "healthy", "ready", "runtime_state", "ui_url")}
    print(json.dumps(report, indent=2))
    return 0 if all(report.get(key) for key in ("process_running", "healthy", "ready")) else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, RuntimeError, subprocess.TimeoutExpired):
        print("Notebook tunnel needs attention. Inspect tunnel-client runtimes status research-notebook --json and its local log.", file=sys.stderr)
        sys.exit(1)
