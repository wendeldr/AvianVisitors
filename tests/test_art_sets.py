"""Harper and Christmas art laid over the included Woodblock."""
from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
CROW = "corvus-brachyrhynchos"


@unittest.skipUnless(shutil.which("php"), "PHP is not installed")
class HolidayArt(unittest.TestCase):
    def start(self, now: str, holiday: bool = True, zone: str = "America/New_York",
              harper: str = "absent") -> None:
        temp = Path(tempfile.mkdtemp(prefix="avian-holiday-"))
        self.addCleanup(shutil.rmtree, temp, True)
        web = temp / "www"
        for relative in ["avian/api/bundle-assets.php", "avian/api/bundle-runtime.php",
                         "avian/api/cutout.php", "avian/frontend/dims.json", "avian/frontend/masks.json",
                         f"avian/assets/illustrations/{CROW}.png", f"avian/assets/illustrations/{CROW}-2.png"]:
            (web / relative).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / relative, web / relative)
        self.plain = (web / f"avian/assets/illustrations/{CROW}.png").read_bytes()
        self.festive = self.plain + b"holiday"
        self.web, self.small = web, temp / "web-art"
        root = temp / "holiday"
        (root / "illustrations").mkdir(parents=True)
        if holiday:
            (root / "illustrations" / f"{CROW}.png").write_bytes(self.festive)
            (root / "dims.json").write_text(json.dumps({CROW: [500, 560]}))
            (root / "masks.json").write_text(json.dumps({CROW: {"w": 1, "h": 1, "bits": "gA=="}}))
            for path in root.glob("*.json"):
                path.chmod(0o644)
        lock = temp / "generation.lock"
        lock.touch()
        lock.chmod(0o600)
        state = temp / "content.revision"
        state.write_text("d" * 64 + "\n")
        state.chmod(0o600)
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            self.port = listener.getsockname()[1]
        env = dict(os.environ, AVIAN_BUNDLE_ROOT=str(temp / "bundles"), AVIAN_GENERATION_LOCK=str(lock),
                   AVIAN_ART_REVISION_STATE=str(state), AVIAN_HOLIDAY_ROOT=str(root), AVIAN_WEB_ART_ROOT=str(self.small), AVIAN_HARPER_ROOT=str(temp / harper),
                   AVIAN_BUNDLE_PROVISIONED_MARKER=str(temp / "absent"),
                   AVIAN_HOLIDAY_NOW=now, AVIAN_STATION_TIMEZONE=zone)
        server = subprocess.Popen(["php", "-S", f"127.0.0.1:{self.port}", "-t", str(web)],
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env)
        self.addCleanup(server.wait)
        self.addCleanup(server.terminate)
        for _ in range(100):
            try:
                self.get("bundle-assets.php")
                return
            except OSError:
                time.sleep(0.05)
        self.fail("PHP test server did not start")

    def get(self, path: str, headers: dict | None = None):
        request = urllib.request.Request(f"http://127.0.0.1:{self.port}/avian/api/{path}", headers=headers or {})
        try:
            with urllib.request.urlopen(request, timeout=10) as response:
                return response.status, response.headers, response.read()
        except urllib.error.HTTPError as error:
            return error.code, error.headers, error.read()

    def test_december_serves_holiday_art(self) -> None:
        self.start("2026-12-17T12:00:00-05:00")
        status, headers, body = self.get("bundle-assets.php")
        self.assertEqual(status, 200, body[:200])
        tag = headers["X-Avian-Art"]
        self.assertRegex(tag, r"\Aholiday-[0-9a-f]{16}\Z")
        self.assertIn("-" + tag, headers["ETag"])
        self.assertEqual(set(json.loads(body)), {"ok", "active", "dims", "masks"})
        status, _, body = self.get("bundle-assets.php?art=" + tag)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["dims"], {CROW: [500, 560]})
        crow = "cutout.php?sci=Corvus%20brachyrhynchos"
        self.assertEqual(self.get(crow + "&art=" + tag)[2], self.festive)
        self.assertEqual(self.get(crow)[2], self.plain)
        status, _, flight = self.get(crow + "&pose=2&art=" + tag)
        self.assertEqual(status, 200)
        self.assertNotEqual(flight, self.festive, "a pose without holiday art keeps its own picture")

    def test_harper_is_offered_all_year(self) -> None:
        self.start("2026-07-04T12:00:00-04:00", harper="holiday")
        tag = self.get("bundle-assets.php")[1]["X-Avian-Art"]
        self.assertRegex(tag, r"\Aharper-[0-9a-f]{16}\Z")
        self.assertEqual(json.loads(self.get("bundle-assets.php?art=" + tag)[2])["art"], tag)
        self.assertEqual(self.get("cutout.php?sci=Corvus%20brachyrhynchos&art=" + tag)[2], self.festive)

    def test_season_follows_the_station_calendar(self) -> None:
        for now, festive in [("2026-11-30T23:59:00-05:00", False), ("2026-12-01T00:00:00-05:00", True),
                             ("2026-12-31T23:59:00-05:00", True), ("2027-01-01T00:00:00-05:00", False)]:
            with self.subTest(now=now):
                self.start(now)
                _, headers, _ = self.get("bundle-assets.php")
                self.assertEqual(headers["X-Avian-Art"] is not None, festive)
                self.assertEqual("holiday" in headers["ETag"], festive)
                self.assertEqual(self.get("bundle-assets.php?art=holiday-0123456789abcdef")[0], 404)

    def test_missing_art_changes_nothing(self) -> None:
        self.start("2026-12-17T12:00:00-05:00", holiday=False)
        status, headers, _ = self.get("bundle-assets.php")
        self.assertEqual(status, 200)
        self.assertIsNone(headers["X-Avian-Art"])
        status, _, body = self.get("cutout.php?sci=Corvus%20brachyrhynchos&art=holiday-0123456789abcdef")
        self.assertEqual((status, body), (200, self.plain))

    def test_small_copy_is_sent_only_while_it_matches(self) -> None:
        self.start("2026-07-04T12:00:00-04:00")
        crow, webp = "cutout.php?sci=Corvus%20brachyrhynchos", {"Accept": "image/webp,*/*"}
        self.assertEqual(self.get(crow, webp)[2], self.plain, "no copy yet")
        assets = self.web / "avian/assets"
        subprocess.run([sys.executable, ROOT / "avian/scripts/web_art.py", "--out", self.small, assets],
                       check=True, stdout=subprocess.DEVNULL)
        status, headers, body = self.get(crow, webp)
        self.assertEqual((status, headers["Content-Type"], headers["Vary"]), (200, "image/webp", "Accept"))
        self.assertEqual(body[8:12], b"WEBP")
        self.assertLess(len(body), len(self.plain) / 2)
        self.assertEqual(self.get(crow)[2], self.plain, "browsers without WebP get the original")
        os.utime(assets / f"illustrations/{CROW}.png", (1, 1))
        self.assertEqual(self.get(crow, webp)[2], self.plain, "a changed picture drops its old copy")


if __name__ == "__main__":
    unittest.main()
