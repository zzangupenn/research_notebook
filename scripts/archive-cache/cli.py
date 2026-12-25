#!/usr/bin/env python3
import argparse
import sqlite3
import subprocess
import sys

from client import Cache, byte_count, normalize, remote, sqlite_writable_error, warn
from common import ArchiveError, fail
from operations import archive, backfill, checkout, publish, retire_links


def parser():
    top = argparse.ArgumentParser(prog="archive-cache", description="Browse, cache and manage research files archived on cluster-a.")
    commands = top.add_subparsers(dest="command", required=True)
    for name, help_text in {
        "get": "Print the verified local path, fetching on a miss",
        "refresh": "Fetch the current version and print the local path",
        "stream": "Read bytes from cluster-a without filling the cache",
        "verify": "Check the local payload against its saved digest",
        "pin": "Protect a cached file from pruning",
        "unpin": "Allow a cached file to be pruned",
    }.items():
        cmd = commands.add_parser(name, help=help_text)
        cmd.add_argument("key")
    for name in ("ls", "tree"):
        cmd = commands.add_parser(name, help="Browse saved or remote directory listings")
        cmd.add_argument("key", nargs="?", default="")
        cmd.add_argument("--refresh", action="store_true")
        if name == "tree":
            cmd.add_argument("--depth", type=int, default=2)
    search = commands.add_parser("find", help="Find archive names by glob")
    search.add_argument("key", nargs="?", default="")
    search.add_argument("--name", required=True)
    search.add_argument("--all", action="store_true")
    commands.add_parser("status", help="Show cache usage and capacity")
    log = commands.add_parser("log", help="Show cache event history")
    log.add_argument("key", nargs="?", default="")
    prune = commands.add_parser("prune", help="Preview or explicitly apply cache eviction")
    prune.add_argument("--free")
    mode = prune.add_mutually_exclusive_group(required=True)
    mode.add_argument("--dry-run", action="store_true")
    mode.add_argument("--apply", metavar="PLAN")
    lease = commands.add_parser("with-file", help="Hold a cached file while a command reads it")
    lease.add_argument("key")
    lease.add_argument("argv", nargs=argparse.REMAINDER)
    check = commands.add_parser("checkout", help="Make a writable workspace copy")
    check.add_argument("key")
    check.add_argument("--to", required=True)
    check.add_argument("--offline", action="store_true")
    edit = commands.add_parser("publish", help="Publish a workspace draft with revision checking")
    edit.add_argument("draft")
    edit.add_argument("--new", metavar="KEY", help="Publish only if this key is absent")
    move = commands.add_parser("archive", help="Verify, publish, and retire selected local originals")
    move.add_argument("items", nargs="*")
    move.add_argument("--to", metavar="PROJECT/EXPERIMENT")
    move.add_argument("--index", default="research-archive-index.md")
    move.add_argument("--resume", metavar="BATCH")
    move.add_argument("--quiescent", action="store_true", help="Confirm the selected sources have no active writers or consumers")
    copies = commands.add_parser("backfill", help="Explicitly prefetch a completed archive batch for reading")
    copies.add_argument("batch")
    links = commands.add_parser("retire-links", help="Replace verified archive shortcuts with a Markdown index")
    links.add_argument("--parent")
    links.add_argument("--to")
    links.add_argument("--resume")
    links.add_argument("--index", default="research-archive-index.md")
    links.add_argument("names", nargs="*")
    return top


def main():
    top = parser()
    args = top.parse_args()
    command = args.command
    key = normalize(args.key) if hasattr(args, "key") else None
    if command == "archive":
        if bool(args.resume) == bool(args.to) or (args.resume and args.items):
            top.error("Use --to PROJECT/EXPERIMENT with source items, or use --resume BATCH")
        return archive(args)
    if command == "backfill":
        return backfill(args.batch)
    if command == "retire-links":
        if (args.resume and (args.parent or args.to or args.names)) or (
                not args.resume and not (args.parent and args.to and args.names)):
            top.error("Use --parent and --to with shortcut names, or use --resume BATCH")
        return retire_links(args)
    if command == "checkout":
        return checkout(key, args.to, args.offline)
    if command == "publish":
        return publish(args.draft, args.new)
    if command == "stream":
        return remote("stream", key=key, output=sys.stdout.buffer)
    cache = Cache()
    if command in ("ls", "tree", "find"):
        try:
            cache.seed_deferred()
        except sqlite3.Error as error:
            if not sqlite_writable_error(error):
                raise
            warn("Directory listing import deferred. Cache catalog is full or read-only.")
    if command in ("get", "refresh"):
        print(cache.get(key, refresh=command == "refresh"))
    elif command == "status":
        cache.status()
    elif command == "log":
        cache.log(key)
    elif command in ("ls", "tree"):
        depth = getattr(args, "depth", 1)
        if depth < 1:
            fail("Tree depth must be at least one")
        cache.browse(key, depth, args.refresh)
    elif command == "find":
        cache.find(key, args.name, args.all)
    elif command == "prune":
        if args.dry_run != bool(args.free):
            top.error("Use prune --dry-run --free SIZE or prune --apply PLAN")
        cache.prune(byte_count(args.free) if args.free else None, args.apply)
    elif command == "with-file":
        if not args.argv:
            top.error("Supply a command to receive the cached path as its last argument")
        while True:
            cache.get(key)
            with cache.key_lock(key):
                target = cache.local(key)
                if target:
                    subprocess.run([*args.argv, str(target)], check=True)
                    break
    else:
        with cache.key_lock(key):
            cache.resolve_pending(key)
            target = cache.local(key)
            if not target:
                fail(f"No verified local payload for {key}")
            if command == "verify":
                from common import fingerprint
                digest = fingerprint(target)["sha256"]
                if digest != cache.row(key)["sha256"]:
                    fail(f"Local checksum mismatch for {key}")
                print(digest)
            else:
                with cache.db:
                    cache.db.execute("UPDATE files SET pinned=? WHERE key=?", (command == "pin", key))
                print(key)


if __name__ == "__main__":
    try:
        main()
    except (ArchiveError, OSError, sqlite3.Error, subprocess.CalledProcessError) as error:
        warn(f"archive-cache: {error}")
        sys.exit(1)
