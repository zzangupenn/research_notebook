"""Read the published cluster-a archive for the compressed cluster-c backup."""
import hashlib
import json
import os
import shlex
import stat
import subprocess
import sys
from collections import defaultdict
from pathlib import Path

ROOT = Path.home() / "Archives"
LEGACY = Path.home() / "Research/Legacy-archives/example/archive-group"
CONTROL = ROOT / ".archive-cache"


def stream_sha256(file):
    digest = hashlib.sha256()
    for block in iter(lambda: file.read(1024 * 1024), b""):
        digest.update(block)
    return digest.hexdigest()


def base_for(prefix):
    path = ROOT / prefix
    resolved = path.resolve(strict=True)
    if prefix == "Legacy/archive-group":
        if resolved not in (path, LEGACY):
            raise ValueError("Unexpected Example archive link target")
    elif not resolved.is_relative_to(ROOT):
        raise ValueError(f"Backup path outside Archives: {prefix}")
    return resolved


def walk(path, name, recursive=True):
    info = path.lstat()
    yield name, path, info
    if stat.S_ISDIR(info.st_mode) and recursive:
        for child in sorted(path.iterdir()):
            relative = child.name if name == "." else name + "/" + child.name
            yield from walk(child, relative)


def source_stamp(path, info):
    result = [info.st_mode, info.st_ino, info.st_dev, info.st_size,
              info.st_mtime_ns, info.st_ctime_ns, info.st_uid, info.st_gid]
    if stat.S_ISLNK(info.st_mode):
        result.append(os.readlink(path))
    return result


def scan(base, names, recursive=True, manifest=False, hashes=False):
    rows = {}
    sha = hashlib.sha256()
    hardlinks = {}
    for name in sorted(names):
        if Path(name).is_absolute() or ".." in Path(name).parts:
            raise ValueError("Invalid backup entry")
        for relative, path, info in walk(base / name, name, recursive):
            stamp = source_stamp(path, info)
            sha.update(json.dumps([relative, stamp], ensure_ascii=True).encode() + b"\n")
            if not manifest:
                continue
            record = {"mode": stat.S_IMODE(info.st_mode), "mtime": info.st_mtime_ns,
                      "uid": info.st_uid, "gid": info.st_gid}
            rows[relative] = record
            if stat.S_ISLNK(info.st_mode):
                record.update(type="link", target=stamp[-1])
            elif stat.S_ISDIR(info.st_mode):
                record["type"] = "dir"
            elif stat.S_ISREG(info.st_mode):
                inode = (info.st_dev, info.st_ino)
                if inode not in hardlinks:
                    contents = None
                    if hashes:
                        with path.open("rb") as f:
                            contents = stream_sha256(f)
                        if source_stamp(path, path.lstat()) != stamp:
                            raise RuntimeError(f"File changed while hashing {path}")
                    hardlinks[inode] = (relative, contents)
                first, contents = hardlinks[inode]
                record.update(type="file", size=info.st_size, sha256=contents, hardlink=first)
            else:
                raise RuntimeError(f"Unsupported source type {path}")
    return {"stamp": sha.hexdigest(), "entries": rows} if manifest else sha.hexdigest()


def job(prefix, names, output, recursive=True):
    return {"prefix": prefix, "names": names, "artifact": output, "recursive": recursive, "kind": "tar"}


def example_jobs(prefix, path):
    names = sorted(item.name for item in path.iterdir())
    owners = {}
    family = {name: name for name in names}

    def leader(name):
        while family[name] != name:
            name = family[name]
        return name

    sizes = {}
    for name in names:
        allocated = 0
        for _, _, info in walk(path / name, name):
            allocated += info.st_blocks * 512
            if stat.S_ISREG(info.st_mode) and info.st_nlink > 1:
                first = owners.setdefault((info.st_dev, info.st_ino), name)
                family[leader(first)] = leader(name)
        sizes[name] = allocated
    families = defaultdict(list)
    for name in names:
        families[leader(name)].append(name)
    groups = []
    for members in sorted(families.values(), key=lambda group: -sum(sizes[n] for n in group)):
        size = sum(sizes[n] for n in members)
        for index, (amount, group) in enumerate(groups):
            if amount + size <= 6 * 1024**3:
                groups[index] = (amount + size, group + members)
                break
        else:
            groups.append((size, members))
    result = []
    for idx, (size, members) in enumerate(groups, start=1):
        draft = job(prefix, sorted(members), f"{prefix}/part-{idx:03}.tar.zst")
        draft["source_bytes"] = size
        result.append(draft)
    result.append(job(prefix, ["."], f"{prefix}/directory-metadata.tar.zst", recursive=False))
    return result


def collection_jobs(prefix, path):
    names = sorted(child.name for child in path.iterdir())
    owners = {}
    parents = {name: name for name in names}
    sizes = defaultdict(int)

    def leader(name):
        while parents[name] != name:
            name = parents[name]
        return name

    for name in names:
        for _, _, info in walk(path / name, name):
            if not stat.S_ISREG(info.st_mode):
                continue
            if info.st_nlink > 1:
                first = owners.setdefault((info.st_dev, info.st_ino), name)
                parents[leader(name)] = leader(first)
            sizes[name] += info.st_size

    groups = defaultdict(list)
    for name in names:
        groups[leader(name)].append(name)
    for members in sorted(groups.values()):
        if len(members) == 1:
            artifact = f"{prefix}/items/{members[0]}.tar.zst"
        else:
            digest = hashlib.sha256(json.dumps(members).encode()).hexdigest()
            artifact = f"{prefix}/linked-items/{digest}.tar.zst"
        yield {**job(prefix, members, artifact),
               "source_bytes": sum(sizes[name] for name in members)}
    yield job(prefix, ["."], f"{prefix}/directory-metadata.tar.zst", recursive=False)


def plan():
    jobs = []
    for project in sorted(ROOT.iterdir()):
        if project.name == CONTROL.name:
            continue
        if (project.name == "Projects" and not project.is_symlink()
                and (project / ".archive-organized-view.json").is_file()):
            continue
        if not project.is_dir() or project.is_symlink():
            jobs.append(job(".", [project.name], f"root/{project.name}.tar.zst"))
            continue
        jobs.append(job(project.name, ["."], f"{project.name}/directory-metadata.tar.zst", recursive=False))
        for path in sorted(project.iterdir()):
            prefix = f"{project.name}/{path.name}"
            if prefix == "Legacy/archive-group":
                jobs.extend(example_jobs(prefix, base_for(prefix)))
            elif (prefix == "Documents/Research" and path.is_dir() and not path.is_symlink()
                  and (path / "workspace-directory-metadata.tar.zst").is_file()
                  and (path / "SHA256SUMS").is_file()):
                checksums = {name: digest for digest, name in
                             (line.split("  ", 1) for line in (path / "SHA256SUMS").read_text().splitlines())}
                compressed = {child.name for child in path.iterdir()
                              if child.name.endswith(".tar.zst") and child.is_file() and not child.is_symlink()}
                for name in sorted(compressed):
                    info = (path / name).stat()
                    jobs.append({"prefix": prefix, "names": [name], "kind": "compressed",
                                 "artifact": prefix + "/" + name, "source_bytes": info.st_size,
                                 "published_sha256": checksums.get(name)})
                other = sorted(child.name for child in path.iterdir() if child.name not in compressed)
                if other:
                    jobs.append(job(prefix, other, f"{prefix}/metadata.tar.zst"))
                jobs.append(job(prefix, ["."], f"{prefix}/directory-metadata.tar.zst", recursive=False))
            elif path.is_dir() and not path.is_symlink():
                jobs.extend(collection_jobs(prefix, path))
            else:
                jobs.append(job(project.name, [path.name], f"{prefix}.tar.zst"))
    metadata = []
    for kind, names in (("batches", ("receipt.json",)), ("edits", ("receipt.json", "prior"))):
        for folder in sorted((CONTROL / kind).glob("*")):
            receipt = folder / "receipt.json"
            if not receipt.is_file():
                continue
            record = json.loads(receipt.read_text())
            if not record.get("published"):
                continue
            metadata.extend(f".archive-cache/{kind}/{folder.name}/{name}" for name in names
                            if (folder / name).is_file())
    if metadata:
        jobs.append(job(".", metadata, "archive-metadata/receipts-and-prior-revisions.tar.zst"))
    return jobs


def main():
    action = sys.argv[1]
    if action in ("plan", "inventory"):
        jobs = plan()
        if action == "inventory":
            jobs = [{"spec": spec, "source_stamp": scan(base_for(spec["prefix"]),
                     spec["names"], spec.get("recursive", True))} for spec in jobs]
        print(json.dumps(jobs, ensure_ascii=True))
        return
    spec = json.loads(sys.argv[2]) if len(sys.argv) > 2 else json.load(sys.stdin)
    base = base_for(spec["prefix"])
    names = spec["names"]
    recursive = spec.get("recursive", True)
    if action == "stamp":
        print(scan(base, names, recursive))
    elif action == "manifest":
        known = spec.get("published_sha256")
        result = scan(base, names, recursive, manifest=True, hashes=spec["kind"] == "compressed" and not known)
        if known:
            result["entries"][names[0]]["sha256"] = known
        print(json.dumps(result, ensure_ascii=True))
    elif action == "stream":
        argv = ["tar", "--acls", "--xattrs", "--xattrs-include=*", "--selinux", "--sparse",
                "--numeric-owner", "--format=pax", "-C", str(base), "-cf", "-"]
        if not recursive:
            argv.append("--no-recursion")
        argv.extend(["--", *names])
        digest = hashlib.sha256()
        with subprocess.Popen(argv, stdout=subprocess.PIPE) as tar:
            with subprocess.Popen(["zstd", "-T2", "-1", "-q", "-c"], stdin=subprocess.PIPE) as compress:
                for block in iter(lambda: tar.stdout.read(1024 * 1024), b""):
                    digest.update(block)
                    compress.stdin.write(block)
                compress.stdin.close()
                if tar.wait() or compress.wait():
                    raise RuntimeError(f"Source packaging failed for {spec['artifact']}")
        print("source-tar-sha256 " + digest.hexdigest(), file=sys.stderr)
    else:
        raise ValueError("Unknown backup source operation")


if __name__ == "__main__":
    main()
