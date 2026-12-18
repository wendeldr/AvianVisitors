#!/usr/bin/env python3
"""Make small WebP copies of bird PNGs so pages load quickly over slow Wi-Fi.

Each <folder>/illustrations/<bird>.png gets <out>/<folder name>/<bird>.webp with
the same pixel size. A copy carries its original's modified time; cutout.php uses
it only while the two match. Run again after art changes: only new or changed
pictures are redone.

    web_art.py --out /var/lib/avian-visitors/web-art <folder> [<folder> ...]
"""
import argparse
import os
from multiprocessing import Pool
from pathlib import Path

from PIL import Image


def convert(job):
    source, target, quality = job
    stamp = source.stat().st_mtime_ns
    part = target.with_suffix(".part")
    with Image.open(source) as image:
        image.convert("RGBA").save(part, "WEBP", quality=quality, alpha_quality=100, method=4)
    part.chmod(0o644)
    os.utime(part, ns=(stamp, stamp))
    part.replace(target)


def current(source, target):
    return target.is_file() and int(target.stat().st_mtime) == int(source.stat().st_mtime)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("folders", nargs="+", type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--quality", type=int, default=90)
    args = parser.parse_args()
    jobs = []
    for folder in args.folders:
        out = args.out / folder.resolve().name
        out.mkdir(parents=True, exist_ok=True)
        for source in sorted((folder / "illustrations").glob("*.png")):
            target = out / f"{source.stem}.webp"
            if not current(source, target):
                jobs.append((source, target, args.quality))
    with Pool() as pool:
        for _ in pool.imap_unordered(convert, jobs, chunksize=4):
            pass
    print(f"{len(jobs)} pictures converted")


if __name__ == "__main__":
    main()
