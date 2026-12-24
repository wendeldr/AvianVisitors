#!/usr/bin/env python3
"""Copy another station's detections and its newest and strongest clips onto this one.

The station with the website pulls. The other station only answers: its
authorized_keys entry runs `station_mirror.py serve` and nothing else, so the
key can read detections and clips but cannot log in or change anything.

    station_mirror.py serve          (run by sshd on the other station)
    station_mirror.py pull vevay     (run by a timer on the website station)

Setup is in avian/station-mirror/README.md.
"""
import argparse
import hashlib
import json
import os
import re
import sqlite3
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
DATE = re.compile(r"\A\d{4}-\d{2}-\d{2}\Z")
CLIP = re.compile(r"\A\d{4}-\d{2}-\d{2}/[^/\x00-\x1f]+/[^/\x00-\x1f]+\Z")
COLUMNS = ("Date", "Time", "Sci_Name", "Com_Name", "Confidence", "Cutoff", "Week", "Sens", "Overlap", "File_Name")
PICK = ",".join(COLUMNS)
MAX_CLIP = 64 * 1024 * 1024
SCHEMA = """
CREATE TABLE IF NOT EXISTS detections (
  Date DATE, Time TIME, Sci_Name VARCHAR(100) NOT NULL, Com_Name VARCHAR(100) NOT NULL,
  Confidence FLOAT, Lat FLOAT, Lon FLOAT, Cutoff FLOAT, Week INT, Sens FLOAT, Overlap FLOAT,
  File_Name VARCHAR(100) NOT NULL);
CREATE INDEX IF NOT EXISTS "detections_Com_Name" ON "detections" ("Com_Name");
CREATE INDEX IF NOT EXISTS "detections_Sci_Name" ON "detections" ("Sci_Name");
CREATE INDEX IF NOT EXISTS "detections_Date_Time" ON "detections" ("Date" DESC, "Time" DESC);
"""


def safe_clip(path):
    return isinstance(path, str) and CLIP.match(path) is not None and ".." not in path.split("/")


def day_rows(db, date):
    return [list(row) for row in db.execute(
        f"SELECT {PICK} FROM detections WHERE Date=? ORDER BY Time, Sci_Name, File_Name, Confidence, rowid", (date,))]


def day_table(db):
    """{date: fingerprint}, so only days that differ are sent."""
    table, count, digest, current = {}, 0, None, None
    for row in db.execute(f"SELECT {PICK} FROM detections ORDER BY Date, Time, Sci_Name, File_Name, Confidence, rowid"):
        if row[0] != current:
            if current is not None:
                table[current] = f"{count}:{digest.hexdigest()}"
            current, count, digest = row[0], 0, hashlib.sha256()
        digest.update(json.dumps(row).encode())
        count += 1
    if current is not None:
        table[current] = f"{count}:{digest.hexdigest()}"
    return {date: mark for date, mark in table.items() if DATE.match(str(date))}


def best_clips(db, by_date, keep):
    """Each species' newest `keep` clips still on disk and its strongest `keep`, with their spectrograms."""
    folders, found = {}, {}
    for date, sci, name, conf in db.execute(
            "SELECT Date, Sci_Name, File_Name, Confidence FROM detections ORDER BY Date DESC, Time DESC"):
        if not DATE.match(str(date)):
            continue
        if date not in folders:
            folders[date] = {}
            day = by_date / date
            if day.is_dir():
                for folder in os.scandir(day):
                    if folder.is_dir(follow_symlinks=False) and not folder.name.startswith("."):
                        for file in os.scandir(folder.path):
                            if file.is_file(follow_symlinks=False):
                                folders[date][file.name] = folder.name
        folder = folders[date].get(name)
        path = f"{date}/{folder}/{name}"
        if folder is None or not safe_clip(path):
            continue
        found.setdefault(sci, []).append((float(conf or 0), path, name + ".png" in folders[date]))
    wanted = {}
    for clips in found.values():
        # sorted() is stable, so equally strong clips stay newest first, as the page lists them.
        for _, path, picture in clips[:keep] + sorted(clips, key=lambda clip: -clip[0])[:keep]:
            wanted[path] = None
            if picture:
                wanted[path + ".png"] = None
    return list(wanted)


def station_info(conf):
    info = {}
    for line in conf.read_text(errors="replace").splitlines():
        match = re.match(r"""\s*(LATITUDE|LONGITUDE)\s*=\s*["']?(-?\d+(?:\.\d+)?)["']?\s*(?:#.*)?\Z""", line)
        if match:
            info[match[1]] = match[2]
    return info


def serve(source, sink, database, by_date, conf):
    db = sqlite3.connect(f"file:{database}?mode=ro", uri=True, timeout=10)

    def reply(value):
        sink.write(json.dumps(value).encode() + b"\n")
        sink.flush()

    for line in iter(lambda: source.readline(65536), b""):
        try:
            ask = json.loads(line)
            op = ask["op"]
            if op == "info":
                reply(station_info(conf))
            elif op == "days":
                reply(day_table(db))
            elif op == "rows" and DATE.match(ask["date"]):
                reply(day_rows(db, ask["date"]))
            elif op == "clips":
                reply(best_clips(db, by_date, max(0, min(500, int(ask["keep"])))))
            elif op == "get" and safe_clip(ask["path"]):
                path = by_date / ask["path"]
                data = None
                if path.resolve().is_relative_to(by_date.resolve()) and path.is_file() and path.stat().st_size <= MAX_CLIP:
                    data = path.read_bytes()
                reply({"size": None if data is None else len(data)})
                if data is not None:
                    sink.write(data)
                    sink.flush()
            else:
                reply({"error": "bad request"})
        except (KeyError, TypeError, ValueError, OSError, sqlite3.Error):
            reply({"error": "failed"})
    db.close()


class Remote:
    def __init__(self, command):
        self.process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def ask(self, **request):
        self.process.stdin.write(json.dumps(request).encode() + b"\n")
        self.process.stdin.flush()
        line = self.process.stdout.readline()
        if not line:
            raise RuntimeError("the other station did not answer")
        answer = json.loads(line)
        if isinstance(answer, dict) and "error" in answer:
            raise RuntimeError(f"the other station refused {request['op']}")
        return answer

    def get(self, path):
        size = self.ask(op="get", path=path)["size"]
        if size is None:
            return None
        data = self.process.stdout.read(size)
        if len(data) != size:
            raise RuntimeError("a clip arrived incomplete")
        return data

    def close(self):
        self.process.stdin.close()
        self.process.wait(timeout=30)


def write_file(path, data):
    part = path.with_name("." + path.name + ".part")
    part.write_bytes(data)
    part.chmod(0o644)
    part.replace(path)


def pull(remote, folder, keep):
    folder.mkdir(mode=0o755, exist_ok=True)
    by_date = folder / "By_Date"
    by_date.mkdir(mode=0o755, exist_ok=True)
    info = remote.ask(op="info")
    write_file(folder / "station.conf", "".join(
        f"{key}={float(info[key])}\n" for key in ("LATITUDE", "LONGITUDE") if key in info).encode())

    theirs = remote.ask(op="days")
    db = sqlite3.connect(folder / "birds.db", timeout=30)
    db.executescript(SCHEMA)
    ours = day_table(db)
    changed = [date for date in sorted(theirs) if theirs[date] != ours.get(date)]
    fresh = {date: remote.ask(op="rows", date=date) for date in changed}
    with db:
        for date in [date for date in ours if date not in theirs] + changed:
            db.execute("DELETE FROM detections WHERE Date=?", (date,))
        for rows in fresh.values():
            db.executemany(f"INSERT INTO detections({PICK}) VALUES ({','.join('?' * len(COLUMNS))})", rows)
    db.close()
    (folder / "birds.db").chmod(0o644)

    wanted = [path for path in remote.ask(op="clips", keep=keep) if safe_clip(path)]
    added = 0
    for path in wanted:
        target = by_date / path
        if target.is_file():
            continue
        data = remote.get(path)
        if data is None:
            continue
        target.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
        write_file(target, data)
        added += 1
    kept, removed = set(wanted), 0
    for file in sorted(by_date.rglob("*"), reverse=True):
        if file.is_dir():
            if not any(file.iterdir()):
                file.rmdir()
        elif file.relative_to(by_date).as_posix() not in kept:
            file.unlink()
            removed += 1
    return len(changed), added, removed


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("serve")
    puller = commands.add_parser("pull")
    puller.add_argument("name")
    puller.add_argument("--root", type=Path, default=Path("/var/lib/avian-visitors/stations"))
    args = parser.parse_args()
    if args.command == "serve":
        serve(sys.stdin.buffer, sys.stdout.buffer, REPO / "scripts/birds.db",
              REPO.parent / "BirdSongs/Extracted/By_Date", Path("/etc/birdnet/birdnet.conf"))
        return
    mirror = json.loads((args.root / "stations.json").read_text())["mirrors"][args.name]
    os.umask(0o022)
    remote = Remote(["ssh", "-C", "-T", "-i", str(Path.home() / ".ssh/avian_mirror"), "-o", "IdentitiesOnly=yes",
                     "-o", "BatchMode=yes", "-o", "ConnectTimeout=20", "-o", "ServerAliveInterval=15",
                     "--", mirror["ssh"]])
    days, added, removed = pull(remote, args.root / args.name, int(mirror.get("keep", 25)))
    remote.close()
    print(f"{args.name}: {days} days updated, {added} files added, {removed} removed")


if __name__ == "__main__":
    main()
