"""Local Cargo storage maintenance for macOS and Linux. No global cache edits."""
import argparse
from contextlib import ExitStack
import fcntl
import math
import os
from pathlib import Path
import shutil
import subprocess
import time
import zipfile

ROOT = Path(__file__).resolve().parents[1]
TARGET = ROOT / "src-tauri/target"
DAY = 86400
GIB = 1024 ** 3
SNAPSHOTS = ("pre-300.5", "pre-300.5-b")
CACHE = ("incremental", ".fingerprint", "build", "deps", "examples")
LOCKS = (".cargo-lock", ".cargo-build-lock", ".cargo-artifact-lock")


def local(path):
    # Refuse linked ancestors as well as linked cleanup roots.
    return path.resolve() == path and ROOT in path.parents and path.exists()


def size(path):
    if not local(path):
        return 0
    return int(subprocess.check_output(["du", "-sk", str(path)]).split()[0]) * 1024


def report():
    for path in [TARGET, ROOT / "evidence", ROOT / "node_modules", ROOT / "dist", ROOT / "coverage"]:
        if local(path):
            print(f"{size(path)/GIB:7.2f} GiB  {path.relative_to(ROOT)}")
            if path == TARGET:
                for child in sorted(path.iterdir()):
                    used = size(child)
                    if used >= 1024 ** 2:
                        print(f"{used/GIB:7.2f} GiB    {child.name}")


def newest(path):
    return max([path.stat().st_mtime] + [item.lstat().st_mtime for item in path.rglob("*")])


def remove(path, dry):
    if not local(path):
        return
    print("Would remove" if dry else "Removing", path.relative_to(ROOT))
    if not dry:
        if path.is_dir():
            shutil.rmtree(path)
        else:
            path.unlink()


def profiles():
    host = next(line.split()[1] for line in subprocess.check_output(
        ["rustc", "-vV"], text=True).splitlines() if line.startswith("host:"))
    for name in SNAPSHOTS:
        yield TARGET / name, "snapshot"
    for profile in ("debug", "release"):
        yield TARGET / host / profile, "legacy"
    yield TARGET / "wdio/release", "wdio"
    yield TARGET / "debug", "debug"
    yield TARGET / "release", "release"
    yield TARGET / "wasm32-unknown-unknown/release", "wasm"


def clean_profile(path, kind, mode, dry, cutoff):
    if not local(path):
        return
    # Keep lock files in place so waiting Cargo processes use the same inode.
    with ExitStack() as stack:
        locks = ([p for p in path.rglob(".cargo*lock") if p.name in LOCKS]
                 if kind == "snapshot" else [path / name for name in LOCKS])
        for lock in locks:
            if local(lock):
                file = stack.enter_context(lock.open("rb"))
                try:
                    fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    print("Skipping busy build", path)
                    return
        if mode == "auto" and newest(path) > cutoff:
            return
        if kind == "snapshot":
            remove(path, dry)
            return
        # Explicit --target builds may also own this path. Only retire a
        # native triple directory if its outputs are exclusively MCP helpers.
        if kind == "legacy" and mode == "dev":
            if any(p.name not in LOCKS + CACHE and
                   not p.name.startswith(("modler-mcp", "libmodler_mcp."))
                   for p in path.iterdir()):
                print("Keeping shared target", path)
                return
        if mode == "deep" or (kind == "legacy" and mode == "dev"):
            for child in sorted(path.iterdir()):
                if child.name not in LOCKS:
                    remove(child, dry)
            return
        # Keep runnable apps, fixtures, staged helpers and release bundles.
        names = CACHE if mode == "auto" or kind == "wdio" else ("incremental",)
        for name in names:
            remove(path / name, dry)
        if kind == "wdio":
            remove(path / "liblowpoly_modler_lib.rlib", dry)
        for suffix in ("a", "dylib", "so"):
            remove(path / f"liblowpoly_modler_lib.{suffix}", dry)


def cleanup(mode, dry, budget, days):
    if not local(TARGET):
        return
    stamp = TARGET / ".storage-check"
    now = time.time()
    if mode == "auto":
        if budget == 0 or (local(stamp) and now - stamp.stat().st_mtime < DAY and not dry):
            return
        if not dry and not stamp.is_symlink():
            stamp.touch()
        if size(TARGET) <= budget * GIB:
            return
    for path, kind in profiles():
        if mode == "wdio" and kind != "wdio":
            continue
        if not local(path):
            continue
        clean_profile(path, kind, mode, dry, now - days * DAY)
        if mode == "auto" and not dry and size(TARGET) <= budget * GIB:
            break
    if mode == "deep":
        remove(TARGET / "normal-bake-wasm-assets", dry)


def archive(days, dry):
    evidence = ROOT / "evidence"
    if not local(evidence):
        return
    cutoff = time.time() - days * DAY
    for folder in sorted(evidence.glob("lowpoly-modler-*")):
        if not local(folder) or not folder.is_dir() or newest(folder) > cutoff:
            continue
        files = sorted(folder.rglob("*"))
        if any(p.is_symlink() or not (p.is_dir() or p.is_file()) for p in files):
            continue
        dest = folder.with_name(folder.name + ".zip")
        if dest.exists() or dest.is_symlink():
            continue
        print("Would archive" if dry else "Archiving", folder.name)
        if dry:
            continue
        with zipfile.ZipFile(dest, "x", zipfile.ZIP_DEFLATED) as output:
            for file in files:
                output.write(file, file.relative_to(evidence))
        with zipfile.ZipFile(dest) as saved:
            if saved.testzip() or newest(folder) > cutoff or files != sorted(folder.rglob("*")):
                raise RuntimeError(f"Evidence changed or archive failed verification. Kept {folder}")
        shutil.rmtree(folder)


def number(key, default, minimum):
    value = float(os.environ.get(key, default))
    if not math.isfinite(value) or value < minimum:
        raise ValueError(f"{key} must be at least {minimum}")
    return value


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["usage", "dev", "deep", "auto", "wdio", "archive"])
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    if args.mode == "usage":
        report()
    elif args.mode == "archive":
        archive(number("MODLER_EVIDENCE_DAYS", 30, 1), args.dry_run)
    else:
        cleanup(args.mode, args.dry_run, number("MODLER_TARGET_GIB", 8, 0),
                number("MODLER_STALE_DAYS", 7, 1))
