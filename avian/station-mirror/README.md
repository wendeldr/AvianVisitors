# Show another station on this website

The website station copies the other station's detections, plus the newest clips
of each species, every five minutes. The page's station switch then works for
both, and keeps working while the other station is offline.

On the **website station** (edit `User=` and the path in the service if your username is not `dan`):

```bash
ssh-keygen -t ed25519 -N '' -C avian-mirror -f ~/.ssh/avian_mirror
sudo install -d -o "$USER" -g "$USER" -m 0755 /var/lib/avian-visitors/stations
cat > /var/lib/avian-visitors/stations/stations.json <<'JSON'
{"home": "milford", "mirrors": {"vevay": {"ssh": "you@other-station", "keep": 25}}}
JSON
sudo cp ~/BirdNET-Pi/avian/station-mirror/avian-station-mirror@.* /etc/systemd/system/
sudo systemctl daemon-reload
```

On the **other station**, add one line to `~/.ssh/authorized_keys`. The key can
only run the read-only `serve` command:

```
restrict,command="/usr/bin/python3 /home/dan/BirdNET-Pi/avian/scripts/station_mirror.py serve" ssh-ed25519 AAAA... avian-mirror
```

Back on the website station, connect once to accept the host key, then start it:

```bash
ssh -i ~/.ssh/avian_mirror you@other-station </dev/null
sudo systemctl enable --now avian-station-mirror@vevay.timer
```

`keep` is how many clips per species to copy: that many of the newest and that many
of the strongest. Station names are the `data-place`
values of the switch in `avian/frontend/index.html`.
