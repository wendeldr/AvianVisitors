import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import time

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'avian/scripts'))
import station_mirror  # noqa: E402

NOW = time.strftime('%Y-%m-%d')
CARDINAL, WREN = ('Cardinalis cardinalis', 'Northern Cardinal'), ('Thryothorus ludovicianus', 'Carolina Wren')


def add(station, bird, clock, conf=0.9, clip=True, date=NOW):
    folder = bird[1].replace(' ', '_')
    name = f'{folder}-{round(conf * 100)}-{date}-birdnet-{clock}.mp3'
    with sqlite3.connect(station / 'birds.db') as db:
        db.executescript(station_mirror.SCHEMA)
        db.execute('INSERT INTO detections VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
                   (date, clock, *bird, conf, 38.75, -85.07, 0.7, 48, 1.25, 0.0, name))
    if clip:
        path = station / 'By_Date' / date / folder / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes((station.name + name).encode() * 20)
        Path(f'{path}.png').write_bytes(b'p' * 100)
    return name


@pytest.fixture
def vevay(tmp_path):
    station = tmp_path / 'vevay-pi'
    (station / 'By_Date').mkdir(parents=True)
    (station / 'birdnet.conf').write_text('SITE_NAME="bird"\nLATITUDE=38.7500\nLONGITUDE=-85.0700\nICE_PWD=secret\n')
    return station


def sync(station, folder, keep=10):
    code = ('import sys; from pathlib import Path; import station_mirror as m; s = Path(sys.argv[1]);'
            'm.serve(sys.stdin.buffer, sys.stdout.buffer, s / "birds.db", s / "By_Date", s / "birdnet.conf")')
    env = {**os.environ, 'PYTHONPATH': str(ROOT / 'avian/scripts')}
    os.environ['PYTHONPATH'] = env['PYTHONPATH']
    remote = station_mirror.Remote([sys.executable, '-c', code, str(station)])
    try:
        return station_mirror.pull(remote, folder, keep)
    finally:
        remote.close()


def clips(folder):
    return sorted(path.name for path in (folder / 'By_Date').rglob('*') if path.is_file())


def test_pull_copies_rows_and_only_the_newest_clips(vevay, tmp_path):
    names = [add(vevay, CARDINAL, f'08:{minute:02}:00') for minute in range(5)]
    add(vevay, WREN, '07:00:00', date='2026-11-30')
    mirror = tmp_path / 'mirror'
    assert sync(vevay, mirror, keep=2) == (2, 6, 0)
    with sqlite3.connect(mirror / 'birds.db') as db:
        assert db.execute('SELECT COUNT(*), COUNT(Lat), COUNT(Lon) FROM detections').fetchone() == (6, 0, 0)
    assert [name for name in clips(mirror) if name.startswith('Northern') and name.endswith('.mp3')] == names[-2:]
    assert 'secret' not in (mirror / 'station.conf').read_text()
    assert sync(vevay, mirror, keep=2) == (0, 0, 0)


def test_pull_also_copies_the_strongest_clips(vevay, tmp_path):
    names = [add(vevay, CARDINAL, f'08:{minute:02}:00', conf=conf)
             for minute, conf in enumerate((0.75, 0.99, 0.8, 0.71, 0.72))]
    mirror = tmp_path / 'mirror'
    sync(vevay, mirror, keep=2)
    assert {name for name in clips(mirror) if name.endswith('.mp3')} == {names[1], names[2], names[3], names[4]}


def test_pull_follows_new_and_removed_detections(vevay, tmp_path):
    add(vevay, CARDINAL, '08:00:00')
    wrong = add(vevay, WREN, '08:01:00')
    mirror = tmp_path / 'mirror'
    sync(vevay, mirror)
    with sqlite3.connect(vevay / 'birds.db') as db:
        db.execute('DELETE FROM detections WHERE File_Name=?', (wrong,))
    add(vevay, CARDINAL, '09:00:00')
    assert sync(vevay, mirror) == (1, 2, 2)
    with sqlite3.connect(mirror / 'birds.db') as db:
        assert db.execute('SELECT Time FROM detections ORDER BY Time').fetchall() == [('08:00:00',), ('09:00:00',)]
    assert wrong not in clips(mirror)


def test_trimmed_clips_do_not_use_up_the_limit(vevay, tmp_path):
    old = add(vevay, CARDINAL, '08:00:00')
    add(vevay, CARDINAL, '09:00:00', clip=False)
    mirror = tmp_path / 'mirror'
    sync(vevay, mirror, keep=1)
    assert old in clips(mirror)


@pytest.mark.parametrize('path', ['../birdnet.conf', f'{NOW}/../../birdnet.conf', '/etc/passwd', f'{NOW}/a/b/c', f'{NOW}/..'])
def test_serve_refuses_paths_outside_the_clips(path):
    assert not station_mirror.safe_clip(path)


def test_an_unreadable_station_leaves_the_copy_alone(vevay, tmp_path):
    add(vevay, CARDINAL, '08:00:00')
    mirror = tmp_path / 'mirror'
    sync(vevay, mirror)
    (vevay / 'birds.db').write_bytes(b'not a database' * 100)
    with pytest.raises(RuntimeError):
        sync(vevay, mirror)
    with sqlite3.connect(mirror / 'birds.db') as db:
        assert db.execute('SELECT COUNT(*) FROM detections').fetchone() == (1,)


@pytest.fixture
def site(vevay, tmp_path):
    if not shutil.which('php'):
        pytest.skip('PHP is unavailable')
    app = tmp_path / 'home/BirdNET-Pi'
    shutil.copytree(ROOT / 'avian/api', app / 'avian/api')
    shutil.copy(ROOT / 'avian/nonbird.txt', app / 'avian')
    (app / 'scripts').mkdir()
    own = tmp_path / 'own'
    own.mkdir()
    stations = tmp_path / 'stations'
    stations.mkdir()
    add(own, CARDINAL, '00:00:01', conf=0.8)
    add(vevay, CARDINAL, '00:00:02')
    add(vevay, WREN, '00:00:03')
    shutil.copy(own / 'birds.db', app / 'scripts/birds.db')
    songs = tmp_path / 'home/BirdSongs/Extracted'
    songs.mkdir(parents=True)
    shutil.copytree(own / 'By_Date', songs / 'By_Date')
    sync(vevay, stations / 'vevay')
    lock = tmp_path / 'educators.lock'
    lock.touch(mode=0o660)
    lock.chmod(0o660)
    env = {**os.environ, 'AVIAN_STATIONS_ROOT': str(stations), 'AV_EDUCATOR_LOCK_FILE': str(lock),
           'AVIAN_HIDDEN_SOUNDS': str(tmp_path / 'hidden.txt'), 'AV_EDUCATOR_STORE_TEST_METADATA': '1', 'AV_EDUCATOR_STATE_TEST_METADATA': '1',
           'AV_EDUCATOR_STATE_FILE': str(tmp_path / 'educators.state'),
           'AV_EDUCATOR_MAINTENANCE_FILE': str(tmp_path / 'educators.maintenance')}
    run = ('$_GET = json_decode($argv[2], true); $_SERVER["REQUEST_METHOD"] = "GET"; register_shutdown_function('
           'fn() => fwrite(STDERR, (string)(http_response_code() ?: 200))); require $argv[1];')

    def get(script, **query):
        result = subprocess.run(['php', '-d', 'display_errors=0', '-d', 'log_errors=0', '-r', run,
                                 str(app / f'avian/api/{script}.php'), json.dumps(query)],
                                capture_output=True, env=env)
        return int(result.stderr or b'0'), result.stdout

    get.enable = lambda: (stations / 'stations.json').write_text(
        json.dumps({'home': 'milford', 'mirrors': {'vevay': {'ssh': 'x'}, 'absent': {'ssh': 'x'}}}))
    return get


def birds(get, **query):
    status, body = get('birdnet-api', action='lifelist', **query)
    assert status == 200, body
    return {row['sci']: row['n'] for row in json.loads(body)['species']}


def test_a_lone_station_ignores_place(site):
    assert birds(site) == birds(site, place='vevay') == birds(site, place='all') == {CARDINAL[0]: 1}
    assert json.loads(site('birdnet-api', action='recent')[1])['places'] is None


def test_place_picks_whose_birds_are_shown(site):
    site.enable()
    assert birds(site) == birds(site, place='milford') == {CARDINAL[0]: 1}
    assert birds(site, place='vevay') == {CARDINAL[0]: 1, WREN[0]: 1}
    assert birds(site, place='all') == {CARDINAL[0]: 2, WREN[0]: 1}
    assert json.loads(site('birdnet-api', action='recent')[1])['places'] == {
        'home': 'milford', 'available': ['milford', 'vevay']}
    for action in ('stats', 'recent', 'rhythm', 'hourly', 'timeseries', 'firstseen', 'calendar', 'overview'):
        for place in ('vevay', 'all'):
            status, body = site('birdnet-api', action=action, place=place, hours=1000000)
            assert status == 200 and 'error' not in json.loads(body), (action, place, body)
    for place in ('absent', '../own', 'VEVAY'):
        assert site('birdnet-api', action='stats', place=place)[0] == 404
        assert site('recording', sci=CARDINAL[0], place=place)[0] == 404


def test_clips_come_from_the_picked_station(site):
    site.enable()
    for place, owners in (('vevay', [b'vevay-pi']), ('milford', [b'own']), ('all', [b'vevay-pi', b'own'])):
        status, body = site('birdnet-api', action='species', sci=CARDINAL[0], place=place)
        detections = json.loads(body)['detections']
        assert status == 200 and len(detections) == len(owners)
        assert len({row['detection_id'] for row in detections}) == len(owners)
        for row, owner in zip(detections, owners):
            assert row['has_clip'] is True
            assert ('correction_key' in row) is (place == 'milford')
            status, clip = site('recording', file=row['file'], place=place)
            assert status == 200 and clip.startswith(owner)
            assert site('spectrogram', file=row['file'], place=place)[0] == 200
        assert site('recording', sci=CARDINAL[0], place=place)[1].startswith(owners[0])


def test_recordings_list_the_newest_and_strongest_of_each_station(vevay, site, tmp_path):
    site.enable()
    # Thirty newer, weaker clips push the first strong one out of the newest 25.
    for minute in range(30):
        add(vevay, CARDINAL, f'00:{minute + 1:02}:00', conf=0.7 + minute / 1000)
    add(vevay, CARDINAL, '00:40:00', conf=0.99, clip=False)
    sync(vevay, tmp_path / 'stations/vevay', keep=25)

    def lists(place):
        return json.loads(site('birdnet-api', action='species', sci=CARDINAL[0], place=place)[1])['recordings']

    both = lists('all')
    for name in ('recent', 'strongest'):
        assert sorted({row['place'] for row in both[name]}) == ['milford', 'vevay']
        assert sum(row['place'] == 'vevay' for row in both[name]) == 25, 'one station cannot crowd out the other'
    times = [row['t'] for row in both['recent']]
    assert times == sorted(times, reverse=True) and times[0] == '00:30:00', 'a clip that is gone is not listed'
    strengths = [row['conf'] for row in both['strongest']]
    assert strengths == sorted(strengths, reverse=True) and both['strongest'][0]['t'] == '00:00:02'
    assert '00:00:02' not in times
    assert {row['place'] for row in lists('vevay')['strongest']} == {'vevay'}
    assert {row['place'] for row in lists('milford')['recent']} == {'milford'}


def test_usual_times_count_days_per_slot_from_recent_months(vevay, site, tmp_path):
    site.enable()
    day = lambda ago: time.strftime('%Y-%m-%d', time.localtime(time.time() - ago * 86400))
    for ago, clock in ((1, '07:01:00'), (1, '07:02:00'), (1, '07:16:00'), (2, '07:01:00'), (200, '15:00:00')):
        add(vevay, WREN, clock, clip=False, date=day(ago))
    sync(vevay, tmp_path / 'stations/vevay')
    usual = json.loads(site('birdnet-api', action='species', sci=WREN[0], place='vevay')[1])['usual']
    assert usual['days'] == 3
    assert {slot: n for slot, n in enumerate(usual['slots']) if n} == {0: 1, 84: 2, 87: 1}


def test_overview_keeps_each_stations_counts_apart(vevay, site, tmp_path):
    site.enable()
    day = lambda ago: time.strftime('%Y-%m-%d', time.localtime(time.time() - ago * 86400))
    for ago, clock in ((1, '07:10:00'), (1, '07:40:00'), (2, '07:10:00')):
        add(vevay, WREN, clock, clip=False, date=day(ago))
    sync(vevay, tmp_path / 'stations/vevay')
    (tmp_path / 'stations/vevay/station.conf').write_text('LATITUDE=38.75\nLONGITUDE=-85.07\n')
    get = lambda **query: json.loads(site('birdnet-api', action='overview', **query)[1])

    both = get(place='all', hours=1000000)
    assert both['stations'] == ['milford', 'vevay']
    assert both['days'] == {'milford': 1, 'vevay': 3}
    birds = {bird['sci']: bird for bird in both['species']}
    assert {name: sum(hours) for name, hours in birds[CARDINAL[0]]['hours'].items()} == {'milford': 1, 'vevay': 1}
    assert list(birds[WREN[0]]['hours']) == ['vevay'] and birds[WREN[0]]['hours']['vevay'][7] == 3
    assert birds[WREN[0]]['first'] == {'vevay': day(2) + ' 07:10:00'}
    assert [430, 2] in both['minutes']['vevay'] and len(both['minutes']['milford']) == 1
    dawn, rise, sunset, dusk = both['sun']
    assert dawn < rise < sunset < dusk
    assert '38.75' not in json.dumps(both), 'coordinates stay on the station'

    one = get(place='all', date=day(1))
    assert one['days'] == {'milford': 0, 'vevay': 1} and one['until'] is None
    assert [bird['sci'] for bird in one['species']] == [WREN[0]]
    assert get(place='vevay')['stations'] == ['vevay'] and get(place='milford')['stations'] == ['milford']
    assert site('birdnet-api', action='overview', date='2020-13-01')[0] == 400


def test_hidden_sounds_are_left_out_everywhere(vevay, site, tmp_path):
    engine = ('Engine', 'Engine')
    add(vevay, engine, '00:00:04')
    sync(vevay, tmp_path / 'stations/vevay')
    site.enable()
    hidden = tmp_path / 'hidden.txt'
    assert birds(site, place='all', kind='other') == {'Engine': 1}, 'a missing list hides nothing'
    hidden.write_text(f'# a note\nEngine\n{CARDINAL[0]}\n')
    assert birds(site, place='all', kind='other') == {}
    assert birds(site, place='all') == {WREN[0]: 1}
    assert birds(site) == {}
    overview = json.loads(site('birdnet-api', action='overview', place='all', hours='24')[1])
    assert [row['sci'] for row in overview['species']] == [WREN[0]]
    assert json.loads(site('birdnet-api', action='species', sci=CARDINAL[0], place='all')[1])['detections'] == []
    assert len(json.loads(site('birdnet-api', action='species', sci=WREN[0], place='all')[1])['detections']) == 1
    hidden.write_text('')
    assert birds(site, place='all') == {CARDINAL[0]: 2, WREN[0]: 1}


def test_the_owner_changes_what_is_shown(vevay, site, tmp_path):
    site.enable()
    hidden = tmp_path / 'hidden.txt'
    code = ('require $argv[1]; $set = json_decode($argv[2], true);'
            '$saved = $set ? avian_hidden_set($set[0], $set[1]) : null;'
            'echo json_encode([$saved, avian_sound_list()]);')
    library = tmp_path / 'home/BirdNET-Pi/avian/api/hidden-sounds.php'

    def change(*pair):
        env = {**os.environ, 'AVIAN_STATIONS_ROOT': str(tmp_path / 'stations'), 'AVIAN_HIDDEN_SOUNDS': str(hidden)}
        out = subprocess.run(['php', '-r', 'require $argv[3];' + code, str(library), json.dumps(pair),
                              str(library.parent / 'educator-store.php')], capture_output=True, env=env, check=True).stdout
        saved, sounds = json.loads(out)
        return saved, {row['sci']: row for row in sounds}

    assert change('Engine', True)[0] is False, 'without a file nothing is claimed to be saved'
    hidden.touch()
    saved, sounds = change('Human vocal', True)
    assert saved and hidden.read_text() == 'Human vocal\n'
    assert sounds['Human vocal'] == {'sci': 'Human vocal', 'com': 'Human vocal', 'kind': 'other', 'n': 0, 'shown': False}
    assert sounds[CARDINAL[0]] == {'sci': CARDINAL[0], 'com': CARDINAL[1], 'kind': 'bird', 'n': 2, 'shown': True}
    assert 'Acris gryllus' not in sounds, 'frogs never heard are not listed'
    change('Engine', True)
    assert change('Human vocal', False)[1]['Human vocal']['shown']
    assert hidden.read_text() == 'Engine\n'
