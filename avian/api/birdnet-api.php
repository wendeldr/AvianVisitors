<?php
// AvianVisitors - JSON facade over BirdNET-Pi's birds.db. Read-only.
// Symlinked into the BirdNET-Pi Caddy site root at /avian/api/.
//
// Endpoints (?action=...):
//   stats       - totals (detections, unique species, today, last hour)
//   lifelist    - every species with first_seen, last_seen, total_count
//   recent      - &hours=N (default 24): species heard in the window
//   rhythm      - &hours=N: minute-by-minute rhythm for the selected window
//   hourly      - species-by-hour ledger for one calendar day
//   species     - &sci=<sci_name>: per-species detail page
//   timeseries  - &days=N: daily detection counts per species
//   firstseen   - every species' earliest detection
//   calendar    - detection totals by calendar date
//   overview    - the stats page: one window or &date, counted per station
//
// Where stations.json lists other stations, &place=<name>|all picks whose
// detections to read; without it, this station's own (see stations.php).
//
// Default LAN deploy ships without auth. If you've exposed the Pi via
// Cloudflare or a tunnel, add a Caddy `basic_auth` matcher around the
// /avian/api/* path - see avian/forwarding/.

declare(strict_types=1);
header('Content-Type: application/json; charset=utf-8');
header('Referrer-Policy: no-referrer');
header('X-Content-Type-Options: nosniff');
header('Cross-Origin-Resource-Policy: same-origin');

require_once __DIR__ . '/educator-scope.php';
require_once __DIR__ . '/admin-auth.php';
require_once __DIR__ . '/detection-correction.php';
require_once __DIR__ . '/stations.php';
require_once __DIR__ . '/hidden-sounds.php';

// PHP resolves __DIR__ through symlinks to the realpath. This script
// lives at $HOME/BirdNET-Pi/avian/api/birdnet-api.php (served via the
// ${EXTRACTED}/avian symlink). dirname(..., 2) walks to the BirdNET-Pi
// install root. Works under any username because we never bake the
// home directory in. getenv('HOME') would resolve to /var/lib/caddy
// under PHP-FPM (BirdNET-Pi runs it as the caddy user), so it can't
// be relied on.
$DB_PATH = educator_birds_db_path();
$CONF_PATH = '/etc/birdnet/birdnet.conf';

// SITE_NAME is already public on BirdNET-Pi's legacy homepage. Read only that
// key so the collage can share its canonical title without exposing the rest
// of birdnet.conf, which can contain API and service credentials.
function publicSiteName(string $path): string {
    if (!is_readable($path) || is_dir($path)) return 'BirdNET-Pi';
    $lines = @file($path, FILE_IGNORE_NEW_LINES);
    if (!is_array($lines)) return 'BirdNET-Pi';
    $value = '';
    foreach ($lines as $line) {
        if (trim($line) === '' || str_starts_with(ltrim($line), '#')) continue;
        if (preg_match('/^\s*(?:export\s+)?SITE_NAME\s*=\s*(.*)$/', $line, $match) !== 1) continue;
        $raw = trim($match[1]);
        if (str_starts_with($raw, '"')) {
            if (preg_match('/^"([^"\\\\]*)"\s*(?:#.*)?$/', $raw, $quoted) !== 1) continue;
            $raw = $quoted[1];
        } elseif (str_starts_with($raw, "'")) {
            if (preg_match("/^'([^']*)'\\s*(?:#.*)?$/", $raw, $quoted) !== 1) continue;
            $raw = $quoted[1];
        } else {
            $raw = preg_replace('/\s+#.*$/', '', $raw) ?? '';
            $raw = trim($raw);
        }
        if (strlen($raw) <= 60 && preg_match("/^[A-Za-z0-9 _.,'-]*$/u", $raw) === 1) {
            $value = $raw;
        }
    }
    return $value !== '' ? $value : 'BirdNET-Pi';
}

function publicConfigFlag(string $path, string $key): bool {
    if (!is_readable($path) || is_dir($path)) return false;
    $lines = @file($path, FILE_IGNORE_NEW_LINES);
    if (!is_array($lines)) return false;
    $value = null;
    $pattern = '/^\s*(?:export\s+)?'.preg_quote($key, '/').'\s*=\s*(.*)$/';
    foreach ($lines as $line) {
        if (preg_match($pattern, $line, $match) === 1) {
            $value = strtolower(trim($match[1], " \t\n\r\0\x0B\"'"));
        }
    }
    return in_array($value, ['1', 'true', 'yes', 'on'], true);
}

// Station latitude/longitude, read only to work out sunrise and sunset.
// The coordinates themselves are never sent to visitors.
function stationCoords(string $path): ?array {
    if (!is_readable($path) || is_dir($path)) return null;
    $lines = @file($path, FILE_IGNORE_NEW_LINES);
    if (!is_array($lines)) return null;
    $found = [];
    foreach ($lines as $line) {
        if (preg_match('/^\s*(?:export\s+)?(LATITUDE|LONGITUDE)\s*=\s*["\']?(-?\d+(?:\.\d+)?)["\']?\s*(?:#.*)?$/', $line, $m) === 1) {
            $found[$m[1]] = (float)$m[2];
        }
    }
    if (!isset($found['LATITUDE'], $found['LONGITUDE'])) return null;
    if (abs($found['LATITUDE']) > 90 || abs($found['LONGITUDE']) > 180) return null;
    if ($found['LATITUDE'] == 0.0 && $found['LONGITUDE'] == 0.0) return null;
    return [$found['LATITUDE'], $found['LONGITUDE']];
}

// Dawn (civil twilight), sunrise, sunset and dusk as minutes after local
// midnight for the past eight station days, in the same clock as the
// detection rows. A missing value (polar day/night) is null.
function stationSunTimes(SQLite3 $db, string $confPath): ?array {
    $coords = stationCoords($confPath);
    if ($coords === null) return null;
    $today = one($db, "SELECT DATE('now','localtime') AS d")['d'] ?? date('Y-m-d');
    $out = [];
    for ($i = 0; $i < 8; $i++) {
        $day = date('Y-m-d', strtotime($today . ' 12:00:00 UTC') - $i * 86400);
        $times = sunTimesOn($db, $coords, $day);
        if ($times !== null) $out[$day] = $times;
    }
    return $out;
}

function sunTimesOn(SQLite3 $db, array $coords, string $day): ?array {
    $noon = (int)(one($db, "SELECT strftime('%s', :d || ' 12:00:00', 'utc') AS s", [':d' => $day])['s'] ?? 0);
    if ($noon <= 0) return null;
    $offset = strtotime($day . ' 12:00:00 UTC') - $noon;
    $sun = date_sun_info($noon, $coords[0], $coords[1]);
    $times = [];
    foreach (['civil_twilight_begin', 'sunrise', 'sunset', 'civil_twilight_end'] as $key) {
        $ts = $sun[$key] ?? null;
        $times[] = is_int($ts) ? (int)floor(((($ts + $offset) % 86400) + 86400) % 86400 / 60) : null;
    }
    return $times;
}

// Average dawn, sunrise, sunset and dusk over a span of days and every
// station shown. A long span is sampled rather than worked out day by day.
function averageSunTimes(SQLite3 $db, array $places, string $from, string $to): ?array {
    $start = strtotime($from . ' 12:00:00 UTC');
    $end = strtotime($to . ' 12:00:00 UTC');
    if ($start === false || $end === false || $start > $end) return null;
    $step = max(1, (int)ceil((($end - $start) / 86400 + 1) / 24)) * 86400;
    $seen = [[], [], [], []];
    foreach ($places as $place) {
        $coords = stationCoords($place['conf']);
        if ($coords === null) continue;
        for ($at = $end; $at >= $start; $at -= $step) {
            foreach (sunTimesOn($db, $coords, gmdate('Y-m-d', $at)) ?? [] as $i => $minute) {
                if ($minute !== null) $seen[$i][] = $minute;
            }
        }
    }
    if (!$seen[1]) return null;
    return array_map(fn($m) => $m ? (int)round(array_sum($m) / count($m)) : null, $seen);
}

// When in the day a bird has been around lately, for the popout's "Usually
// heard" graph: up to three months, so it follows the season. For each
// 5-minute slot of the day, how many days the bird was heard in it, so one
// noisy visit does not decide it.
function usualTimes(SQLite3 $db, string $sci): array {
    $recent = "FROM detections WHERE Sci_Name = :sn AND Date >= DATE('now','localtime','-90 day')";
    $slots = array_fill(0, 288, 0);
    foreach (rows($db,
      "SELECT CAST(substr(Time,1,2) AS INT)*12 + CAST(substr(Time,4,2) AS INT)/5 AS slot, "
    . "COUNT(DISTINCT Date) AS n $recent GROUP BY slot", [':sn' => $sci]) as $row) {
        if (isset($slots[(int)$row['slot']])) $slots[(int)$row['slot']] = (int)$row['n'];
    }
    return ['days' => (int)(one($db, "SELECT COUNT(DISTINCT Date) AS n $recent", [':sn' => $sci])['n'] ?? 0), 'slots' => $slots];
}

/**
 * The clips a bird's page lists: from each station its newest and its
 * strongest, RECORDINGS_EACH of both. A clip can be in the two lists.
 */
const RECORDINGS_EACH = 25;
function speciesRecordings(SQLite3 $db, string $sci, string $binding, callable $hasClip, array $names): array {
    $found = [];
    foreach (rows($db, "SELECT detection_id, Date AS d, Time AS t, File_Name AS file, Confidence AS conf, $binding AS binding "
        . 'FROM detections d WHERE Sci_Name = :sn ORDER BY Date DESC, Time DESC', [':sn' => $sci]) as $row) {
        if (!$hasClip($row)) continue;
        $src = intdiv((int)$row['detection_id'], 1000000000000);
        $found[$src][] = $row + ['place' => $names[$src]];
    }
    $newest = fn($a, $b) => [$b['d'], $b['t']] <=> [$a['d'], $a['t']];
    $strongest = fn($a, $b) => ($b['conf'] <=> $a['conf']) ?: $newest($a, $b);
    $lists = [];
    foreach (['recent' => $newest, 'strongest' => $strongest] as $list => $order) {
        $lists[$list] = [];
        foreach ($found as $clips) {
            usort($clips, $order);
            array_push($lists[$list], ...array_slice($clips, 0, RECORDINGS_EACH));
        }
        usort($lists[$list], $order);
    }
    return $lists;
}
// Narrow the temp `detections` view/table (made by
// educator_scope_detection_table) to birds or to non-birds, less whatever the
// owner has hidden, so every query below sees only that. A null kind keeps both.
function applySpeciesKind(SQLite3 $db, ?string $kind, array $sources): void {
    $hidden = avian_hidden_sounds();
    if ($kind === null && !$hidden && count($sources) === 1) return;
    $tests = [];
    foreach (['nonbird' => array_keys(avian_nonbird_labels()), 'hidden' => $hidden] as $table => $names) {
        $db->exec("CREATE TEMP TABLE avian_$table(sci TEXT PRIMARY KEY)");
        $insert = $db->prepare("INSERT OR IGNORE INTO temp.avian_$table(sci) VALUES (:s)");
        foreach ($names as $name) {
            $insert->bindValue(':s', $name, SQLITE3_TEXT);
            $insert->execute()->finalize();
            $insert->reset();
        }
        if ($table === 'nonbird' && $kind === null) continue;
        $tests[] = 'Sci_Name ' . ($table === 'nonbird' && $kind === 'other' ? 'IN' : 'NOT IN')
            . " (SELECT sci FROM temp.avian_$table)";
    }
    $keep = implode(' AND ', $tests);
    $type = $db->querySingle("SELECT type FROM sqlite_temp_master WHERE name='detections' LIMIT 1");
    if ($type === 'view') {
        $db->exec('DROP VIEW temp.detections');
        $db->exec('CREATE TEMP VIEW detections AS SELECT * FROM ' . avian_place_rows_sql($sources) . " WHERE $keep");
    } elseif ($type === 'table') {
        $db->exec("DELETE FROM temp.detections WHERE NOT ($keep)");
    }
}

function recentWindow(
    SQLite3 $db,
    int $hours,
    array $dateContext,
    bool $resetAtMidnight,
    bool $scoped
): array {
    $through = "DATETIME(Date||' '||Time) <= DATETIME(:anchor)";
    $enabled = $resetAtMidnight && !$scoped;
    if ($hours >= 1000000) {
        return [
            'where' => $through,
            'bind' => [':anchor' => $dateContext['anchor']],
            'reset_at_midnight' => $enabled,
            'midnight_clamped' => false,
            'window_start' => null,
        ];
    }
    $statement = $db->prepare(
        "SELECT DATETIME(:anchor,'-".$hours." hours') AS rolling, "
            . "DATETIME(:anchor,'start of day') AS midnight"
    );
    if (!$statement) throw new RuntimeException('could not prepare time window');
    $statement->bindValue(':anchor', $dateContext['anchor'], SQLITE3_TEXT);
    $result = $statement->execute();
    $times = $result ? ($result->fetchArray(SQLITE3_ASSOC) ?: []) : [];
    $rolling = (string)($times['rolling'] ?? '');
    $midnight = (string)($times['midnight'] ?? '');
    $clamped = $enabled
        && !empty($dateContext['is_today'])
        && $rolling !== ''
        && $midnight !== ''
        && $rolling <= $midnight;
    $start = $clamped ? $midnight : $rolling;
    $lowerOperator = $clamped ? '>=' : '>';
    return [
        'where' => $through." AND DATETIME(Date||' '||Time) "
            .$lowerOperator." DATETIME(:window_start)",
        'bind' => [':anchor' => $dateContext['anchor'], ':window_start' => $start],
        'reset_at_midnight' => $enabled,
        'midnight_clamped' => $clamped,
        'window_start' => $start,
    ];
}

if (defined('AVIAN_BIRDNET_API_LIBRARY_ONLY')) return;

$RESET_AT_MIDNIGHT = publicConfigFlag($CONF_PATH, 'RESET_AT_MIDNIGHT');

$educatorDirectRequest = avian_is_direct_local_request($_SERVER);
$educatorSavedRequest = educator_saved_scope_requested($_GET);
$educatorPublicCapability = $educatorSavedRequest;
$educatorIncludePrivateScope = $educatorDirectRequest && !$educatorSavedRequest;
$action = $_GET['action'] ?? 'stats';
// Birds by default; kind=other shows only the model's non-bird labels
// (frogs, insects, mammals and sounds listed in avian/nonbird.txt).
$speciesKind = (($_GET['kind'] ?? '') === 'other') ? 'other' : 'bird';
$educatorScopeProbe = is_string($action) && $action === 'scope-probe';

$places = avian_place_sources($_GET);
if ($places === null) {
    http_response_code(404);
    header('Cache-Control: no-store');
    echo json_encode(['error' => 'unknown place', 'educator_scope' => null]);
    exit;
}
$DB_PATH = $places[0]['db'];
$ownStationOnly = count($places) === 1 && $places[0]['home'];

$db = null;
try {
    if ($educatorScopeProbe) {
        $allowed = ['action' => true, 'edu' => true];
        foreach (array_keys($_GET) as $key) {
            if (!is_string($key) || !isset($allowed[$key])) {
                throw new EducatorScopeError('educator scope probe is invalid', 400);
            }
        }
        $rawActionCount = educator_scope_raw_parameter_count('action');
        if (count($_GET) !== 2
            || !is_string($_GET['edu'] ?? null)
            || preg_match('/\A[cf]_[a-f0-9]{32}\z/D', $_GET['edu']) !== 1
            || ($rawActionCount !== null && $rawActionCount !== 1)) {
            throw new EducatorScopeError('educator scope probe is invalid', 400);
        }
    }
    $educatorScope = educator_resolve_scope($_GET, $ownStationOnly);
} catch (EducatorScopeError $error) {
    [$scopeStatus, $scopeMessage] = educator_public_scope_error(
        $error,
        $educatorPublicCapability
    );
    http_response_code($scopeStatus);
    header('Cache-Control: no-store');
    echo json_encode(['error' => $scopeMessage, 'educator_scope' => null]);
    exit;
}
$educatorProfileForCache = educator_profile_state();
$educatorCacheDisabled = !empty($educatorProfileForCache['valid'])
    && !empty($educatorProfileForCache['enabled']);
header('Cache-Control: ' . (($educatorCacheDisabled || $RESET_AT_MIDNIGHT)
    ? 'no-store'
    : 'public, max-age=30'));

if (!file_exists($DB_PATH)) {
    http_response_code(503);
    echo json_encode([
        'error' => $educatorPublicCapability ? 'saved view unavailable' : 'birds.db not found',
        'educator_scope' => $educatorPublicCapability
            ? null
            : educator_scope_public($educatorScope, $educatorIncludePrivateScope),
    ]);
    educator_scope_release($educatorScope);
    exit;
}

try {
    // Must outlive the SQLite transaction (see detection-correction.php).
    $correctionStream = $action === 'species' && $ownStationOnly && !$educatorSavedRequest ? @fopen($DB_PATH, 'rb') : false;
    $correctionIdentity = $correctionStream ? fstat($correctionStream) : false;
    $db = new SQLite3($DB_PATH, SQLITE3_OPEN_READONLY);
    $db->busyTimeout(2000);
    avian_place_attach($db, $places);
    $db->exec('BEGIN');
    $educatorProbePayload = $educatorScopeProbe
        ? educator_scope_probe($db, $educatorScope)
        : null;
    if (!$educatorScopeProbe) {
        educator_scope_detection_table($db, $educatorScope);
        // One species is looked up by name whatever its kind.
        applySpeciesKind($db, $action === 'species' ? null : $speciesKind, $places);
    }
} catch (Throwable $e) {
    if ($db instanceof SQLite3) {
        try { $db->exec('ROLLBACK'); } catch (Throwable $ignored) {}
        try { $db->close(); } catch (Throwable $ignored) {}
    }
    if ($e instanceof EducatorScopeError) {
        [$status, $message] = educator_public_scope_error($e, $educatorPublicCapability);
    } else {
        $status = $educatorPublicCapability ? 503 : 500;
        $message = $educatorPublicCapability ? 'saved view unavailable' : 'db open failed';
    }
    http_response_code($status);
    echo json_encode([
        'error' => $message,
        'educator_scope' => $educatorPublicCapability
            ? null
            : educator_scope_public($educatorScope, $educatorIncludePrivateScope),
    ]);
    educator_scope_release($educatorScope);
    exit;
}

function birdnetRespond(SQLite3 $db, ?array &$scope, array $payload): void {
    try {
        educator_scope_recheck_generation($db, $scope);
        $payload['educator_scope'] = educator_scope_public(
            $scope,
            avian_is_direct_local_request($_SERVER)
                && !educator_saved_scope_requested($_GET)
        );
        $encoded = json_encode($payload, JSON_THROW_ON_ERROR);
        educator_store_test_hook('birdnet-before-commit');
        $db->exec('COMMIT');
        $db->close();
        echo $encoded;
    } catch (EducatorScopeError $error) {
        try { $db->exec('ROLLBACK'); } catch (Throwable $ignored) {}
        try { $db->close(); } catch (Throwable $ignored) {}
        $publicCapability = educator_saved_scope_requested($_GET);
        [$status, $message] = educator_public_scope_error($error, $publicCapability);
        http_response_code($status);
        try {
            echo json_encode([
                'error' => $message,
                'educator_scope' => $publicCapability ? null : educator_scope_public(
                    $scope,
                    avian_is_direct_local_request($_SERVER)
                        && !educator_saved_scope_requested($_GET)
                ),
            ], JSON_THROW_ON_ERROR);
        } catch (Throwable $encodingError) {
            http_response_code(503);
            echo '{"error":"scoped response could not be encoded","educator_scope":null}';
        }
    } catch (Throwable $error) {
        try { $db->exec('ROLLBACK'); } catch (Throwable $ignored) {}
        try { $db->close(); } catch (Throwable $ignored) {}
        http_response_code(503);
        echo '{"error":"scoped response could not be encoded","educator_scope":null}';
    } finally {
        educator_scope_release($scope);
    }
}

function rows(SQLite3 $db, string $sql, array $bind = []): array {
    $stmt = $db->prepare($sql);
    foreach ($bind as $k => $v) $stmt->bindValue($k, $v);
    $res = $stmt->execute();
    $out = [];
    while ($r = $res->fetchArray(SQLITE3_ASSOC)) $out[] = $r;
    return $out;
}
function one(SQLite3 $db, string $sql, array $bind = []) {
    $r = rows($db, $sql, $bind);
    return $r[0] ?? null;
}

function validIsoDate(string $date): bool {
    $parsed = DateTimeImmutable::createFromFormat('!Y-m-d', $date);
    return $parsed !== false && $parsed->format('Y-m-d') === $date;
}

// A stats date is always interpreted in the station's SQLite local clock.
// Today ends at the current second; a historical date ends at 23:59:59.
// Returning the same shape from every date-aware action keeps the frontend's
// timeline, lists, ledger, and rhythm on one coherent cutoff.
function dateContext(SQLite3 $db, ?array &$educatorScope): array {
    $today = one($db, "SELECT DATE('now','localtime') AS d")['d'] ?? date('Y-m-d');
    $asked = $_GET['date'] ?? null;
    if ($asked !== null && (!is_string($asked) || !validIsoDate($asked) || $asked > $today)) {
        http_response_code(400);
        birdnetRespond($db, $educatorScope, ['error' => 'bad date']);
        exit;
    }
    $scopedLatest = null;
    if ($asked === null && $educatorScope !== null) {
        $latest = one($db, "SELECT MAX(Date||' '||Time) AS t FROM detections");
        $scopedLatest = is_string($latest['t'] ?? null) ? $latest['t'] : null;
    }
    $date = $asked ?? ($scopedLatest !== null ? substr($scopedLatest, 0, 10) : $today);
    $isToday = $date === $today;
    $anchor = $scopedLatest ?? ($isToday
        ? (one($db, "SELECT DATETIME('now','localtime') AS t")['t'] ?? ($today.' 23:59:59'))
        : $date.' 23:59:59');
    return ['date' => $date, 'today' => $today, 'is_today' => $isToday, 'anchor' => $anchor];
}

function windowClause(int $hours): string {
    $through = "DATETIME(Date||' '||Time) <= DATETIME(:anchor)";
    if ($hours >= 1000000) return $through;
    return $through." AND DATETIME(Date||' '||Time) > DATETIME(:anchor,'-".$hours." hours')";
}

if ($educatorScopeProbe) {
    birdnetRespond($db, $educatorScope, $educatorProbePayload);
    exit;
}

switch ($action) {

    case 'stats': {
        $ctx = dateContext($db, $educatorScope);
        $bind = [':anchor' => $ctx['anchor']];
        $total       = (int)(one($db, "SELECT COUNT(*) AS n FROM detections WHERE DATETIME(Date||' '||Time) <= DATETIME(:anchor)", $bind)['n'] ?? 0);
        educator_store_test_hook('birdnet-stats-after-total');
        $species     = (int)(one($db, "SELECT COUNT(DISTINCT Sci_Name) AS n FROM detections WHERE DATETIME(Date||' '||Time) <= DATETIME(:anchor)", $bind)['n'] ?? 0);
        $day         = (int)(one($db, "SELECT COUNT(*) AS n FROM detections WHERE Date = :d", [':d' => $ctx['date']])['n'] ?? 0);
        $daySpec     = (int)(one($db, "SELECT COUNT(DISTINCT Sci_Name) AS n FROM detections WHERE Date = :d", [':d' => $ctx['date']])['n'] ?? 0);
        $lastHour    = (int)(one($db, "SELECT COUNT(*) AS n FROM detections WHERE ".windowClause(1), $bind)['n'] ?? 0);
        $week        = (int)(one($db, "SELECT COUNT(*) AS n FROM detections WHERE ".windowClause(168), $bind)['n'] ?? 0);
        $weekSpec    = (int)(one($db, "SELECT COUNT(DISTINCT Sci_Name) AS n FROM detections WHERE ".windowClause(168), $bind)['n'] ?? 0);
        $first       = one($db, "SELECT MIN(Date) AS d FROM detections WHERE DATETIME(Date||' '||Time) <= DATETIME(:anchor)", $bind);
        birdnetRespond($db, $educatorScope, [
            'totals'    => ['detections' => $total, 'species' => $species],
            'today'     => ['detections' => $day, 'species' => $daySpec],
            'last_hour' => ['detections' => $lastHour],
            'week'      => ['detections' => $week,  'species' => $weekSpec],
            'started'   => $first['d'] ?? null,
            'date'      => $ctx['date'],
            'station_date' => $ctx['today'],
            'is_today'  => $ctx['is_today'],
            'anchor'    => $ctx['anchor'],
            'as_of'     => date('c'),
        ]);
        break;
    }

    case 'lifelist': {
        // n = total calls (matches the `recent` action's alias so the
        // frontend can read either response interchangeably).
        $rs = rows($db,
          "SELECT Sci_Name AS sci, Com_Name AS com, MIN(Date||' '||Time) AS first_seen, "
        . "       MAX(Date||' '||Time) AS last_seen, COUNT(*) AS n, MAX(Confidence) AS best_conf "
        . "FROM detections GROUP BY Sci_Name ORDER BY first_seen ASC"
        );
        birdnetRespond($db, $educatorScope, ['species' => $rs, 'as_of' => date('c')]);
        break;
    }

    case 'recent': {
        // Cap raised to 1,000,000 hours (~114 years) so the frontend's
        // "ALL" button can turn off the time filter without needing a
        // separate code path.
        $hours = max(1, min(1000000, (int)($_GET['hours'] ?? 24)));
        $ctx = dateContext($db, $educatorScope);
        $window = recentWindow(
            $db,
            $hours,
            $ctx,
            $RESET_AT_MIDNIGHT,
            $educatorScope !== null
        );
        $where = $window['where'];
        $bind = $window['bind'];
        // species-collapsed view: one row per species seen in the window,
        // with the file of its highest-confidence detection inside the window.
        $rs = rows($db,
          "SELECT Sci_Name AS sci, Com_Name AS com, COUNT(*) AS n, MAX(Confidence) AS best_conf, "
        . "       MAX(Date||' '||Time) AS last_seen "
        . "FROM detections "
        . "WHERE $where "
        . "GROUP BY Sci_Name ORDER BY last_seen DESC",
          $bind
        );
        // for each row, attach the file of the top-confidence detection in the window
        foreach ($rs as &$r) {
            $best = one($db,
              "SELECT detection_id, File_Name AS file, Date AS d, Time AS t, Confidence AS conf "
            . "FROM detections "
            . "WHERE Sci_Name = :sn "
            . "AND $where "
            . "ORDER BY Confidence DESC LIMIT 1",
              array_merge([':sn' => $r['sci']], $bind)
            );
            $r['top_file'] = $best['file'] ?? null;
            $r['detection_id'] = isset($best['detection_id']) ? (int)$best['detection_id'] : null;
            $r['top_at']   = isset($best['d']) ? ($best['d'].' '.$best['t']) : null;
        }
        birdnetRespond($db, $educatorScope, [
            'hours' => $hours, 'date' => $ctx['date'], 'station_date' => $ctx['today'],
            'is_today' => $ctx['is_today'], 'anchor' => $ctx['anchor'],
            'reset_at_midnight' => $window['reset_at_midnight'],
            'midnight_clamped' => $window['midnight_clamped'],
            'window_start' => $window['window_start'],
            'species' => $rs, 'site_name' => publicSiteName($CONF_PATH),
            'places' => avian_places_public(), 'as_of' => date('c')
        ]);
        break;
    }

    case 'species': {
        $sci = $_GET['sci'] ?? '';
        if ($sci === '') { http_response_code(400); birdnetRespond($db, $educatorScope, ['error' => 'sci= required']); break; }
        $limit = max(1, min(1000, (int)($_GET['limit'] ?? 500)));
        $offset = max(0, (int)($_GET['offset'] ?? 0));
        $binding = $correctionIdentity ? detection_correction_binding_sql($db, false, $correctionStream) : 'NULL';
        $detections = rows($db,
          "SELECT detection_id, Date AS d, Time AS t, File_Name AS file, Confidence AS conf, $binding AS binding "
        . "FROM detections d WHERE Sci_Name = :sn ORDER BY Date DESC, Time DESC "
        . "LIMIT ".$limit." OFFSET ".$offset,
          [':sn' => $sci]
        );
        $signed = function (array $detection) use ($correctionIdentity, $sci): array {
            if ($correctionIdentity && $detection['binding'] !== null) {
                $detection['correction_key'] = detection_correction_key($correctionIdentity, $sci, $detection);
            }
            unset($detection['binding']);
            return $detection;
        };
        $detections = array_map($signed, $detections);
        // The nightly per-bird trim (MAX_FILES_SPECIES) deletes old clips but
        // keeps their detections, which the When heard chart still needs.
        // Mark each detection whose clip is gone so the Recordings list can
        // skip rows that would not play.
        if ($educatorScope === null && $detections) {
            $clips = [];
            $hasClip = function (array $detection) use (&$clips, $places): bool {
                $day = (string)$detection['d'];
                $src = intdiv((int)$detection['detection_id'], 1000000000000);
                if (!isset($clips[$src][$day])) {
                    $clips[$src][$day] = [];
                    $dayDir = $places[$src]['by_date'] . '/' . $day;
                    if (preg_match('/^\d{4}-\d{2}-\d{2}$/', $day) && is_dir($dayDir)) {
                        foreach (scandir($dayDir) ?: [] as $sub) {
                            if ($sub === '' || $sub[0] === '.' || !is_dir("$dayDir/$sub")) continue;
                            foreach (scandir("$dayDir/$sub") ?: [] as $name) $clips[$src][$day][$name] = true;
                        }
                    }
                }
                return isset($clips[$src][$day][(string)$detection['file']]);
            };
            foreach ($detections as &$detection) $detection['has_clip'] = $hasClip($detection);
            unset($detection);
            if ($offset === 0) {
                $recordings = array_map(fn($list) => array_map($signed, $list),
                    speciesRecordings($db, $sci, $binding, $hasClip, avian_source_names($places)));
            }
        }
        $summary = one($db,
          "SELECT Com_Name AS com, COUNT(*) AS total, MIN(Date||' '||Time) AS first_seen, "
        . "       MAX(Date||' '||Time) AS last_seen, MAX(Confidence) AS best_conf "
        . "FROM detections WHERE Sci_Name = :sn",
          [':sn' => $sci]
        );
        birdnetRespond($db, $educatorScope, [
            'sci' => $sci,
            'summary' => $summary,
            'detections' => $detections,
            'recordings' => $recordings ?? null,
            'page' => ['limit' => $limit, 'offset' => $offset, 'returned' => count($detections)],
            'usual' => $educatorScope === null && $offset === 0 ? usualTimes($db, $sci) : null,
            'sun' => $educatorScope === null && $offset === 0 ? stationSunTimes($db, $places[0]['conf']) : null,
        ]);
        break;
    }

    case 'timeseries': {
        // Aggregated time-bucketed counts for the stats charts.
        //   daily   - last $days days, detections + unique species per day
        //   by_hour - detections grouped by hour of day, last 30 days
        // The frontend backfills missing dates with zero - sparse data days
        // are otherwise dropped by the GROUP BY.
        $days = max(1, min(90, (int)($_GET['days'] ?? 30)));
        $seriesAnchor = $educatorScope !== null
            ? (one($db, 'SELECT MAX(Date) AS d FROM detections')['d'] ?? date('Y-m-d'))
            : (one($db, "SELECT DATE('now','localtime') AS d")['d'] ?? date('Y-m-d'));
        $daily = rows($db,
          "SELECT Date AS date, COUNT(*) AS detections, COUNT(DISTINCT Sci_Name) AS species "
        . "FROM detections "
        . "WHERE Date >= DATE(:series_anchor,'-".($days - 1)." day') AND Date<=:series_anchor "
        . "GROUP BY Date ORDER BY Date"
          , [':series_anchor' => $seriesAnchor]
        );
        $by_hour = rows($db,
          "SELECT CAST(strftime('%H', Time) AS INT) AS hour, COUNT(*) AS detections "
        . "FROM detections "
        . "WHERE Date >= DATE(:series_anchor,'-30 day') AND Date<=:series_anchor "
        . "GROUP BY hour ORDER BY hour"
          , [':series_anchor' => $seriesAnchor]
        );
        birdnetRespond($db, $educatorScope, [
            'days'    => $days,
            'daily'   => $daily,
            'by_hour' => $by_hour,
            'as_of'   => date('c'),
        ]);
        break;
    }

    case 'firstseen': {
        // Most recent additions to the life list - first detection per
        // species, sorted by first_seen DESC. Powers the "First Detections"
        // section on the stats view.
        $limit = max(1, min(50, (int)($_GET['limit'] ?? 10)));
        $ctx = dateContext($db, $educatorScope);
        $rs = rows($db,
          "SELECT Sci_Name AS sci, Com_Name AS com, MIN(Date||' '||Time) AS first_seen, "
        . "       COUNT(*) AS total "
        . "FROM detections WHERE DATETIME(Date||' '||Time) <= DATETIME(:anchor) "
        . "GROUP BY Sci_Name ORDER BY first_seen DESC LIMIT :lim",
          [':anchor' => $ctx['anchor'], ':lim' => $limit]
        );
        birdnetRespond($db, $educatorScope, [
            'date' => $ctx['date'], 'station_date' => $ctx['today'],
            'is_today' => $ctx['is_today'], 'species' => $rs, 'as_of' => date('c')
        ]);
        break;
    }

    case 'calendar': {
        // Small date index for the Stats calendar. Counts let the UI mark
        // days with detections without guessing from the currently selected
        // window, while empty days remain selectable and honest.
        $today = one($db, "SELECT DATE('now','localtime') AS d")['d'] ?? date('Y-m-d');
        $rs = rows($db,
          "SELECT Date AS date, COUNT(*) AS detections, "
        . "COUNT(DISTINCT Sci_Name) AS species FROM detections "
        . "WHERE Date <= :today GROUP BY Date ORDER BY Date",
          [':today' => $today]
        );
        birdnetRespond($db, $educatorScope, [
            'station_date' => $today,
            'first_date' => $rs[0]['date'] ?? null,
            'last_date' => $rs ? $rs[count($rs) - 1]['date'] : null,
            'days' => $rs,
            'as_of' => date('c'),
        ]);
        break;
    }

    case 'rhythm': {
        // Minute-of-day pulse for the stats window. Short windows and 24H show
        // one selected day against the preceding week's average. 7D shows the
        // average daily shape of that seven-day block against the seven days
        // immediately before it. ALL intentionally returns the selected day:
        // the global date pager can then walk the station history day by day.
        $days = max(1, min(30, (int)($_GET['days'] ?? 7)));
        $hours = max(1, min(1000000, (int)($_GET['hours'] ?? 24)));
        $ctx = dateContext($db, $educatorScope);
        // Slot 0..1439 = hour*60 + minute.
        $slot = "(CAST(strftime('%H', Time) AS INT) * 60 "
              . "+ CAST(strftime('%M', Time) AS INT))";
        $day = $ctx['date'];
        $isToday = $ctx['is_today'];
        $mode = $hours === 168 ? 'week' : ($hours >= 1000000 ? 'all-day' : 'day');
        if ($mode === 'week') {
            $today = rows($db,
              "SELECT $slot AS slot, ROUND(COUNT(*) * 1.0 / 7, 2) AS detections "
            . "FROM detections WHERE DATETIME(Date||' '||Time) > DATETIME(:anchor,'-168 hours') "
            . "AND DATETIME(Date||' '||Time) <= DATETIME(:anchor) GROUP BY slot ORDER BY slot",
              [':anchor' => $ctx['anchor']]
            );
            $avg = rows($db,
              "SELECT $slot AS slot, ROUND(COUNT(*) * 1.0 / 7, 2) AS avg "
            . "FROM detections WHERE DATETIME(Date||' '||Time) > DATETIME(:anchor,'-336 hours') "
            . "AND DATETIME(Date||' '||Time) <= DATETIME(:anchor,'-168 hours') GROUP BY slot ORDER BY slot",
              [':anchor' => $ctx['anchor']]
            );
        } else {
            $today = rows($db,
              "SELECT $slot AS slot, COUNT(*) AS detections "
            . "FROM detections WHERE Date = :d GROUP BY slot ORDER BY slot",
              [':d' => $day]
            );
            $avg = rows($db,
              "SELECT $slot AS slot, ROUND(COUNT(*) * 1.0 / ".$days.", 2) AS avg "
            . "FROM detections WHERE Date >= DATE(:d,'-".$days." day') AND Date < :d "
            . "GROUP BY slot ORDER BY slot",
              [':d' => $day]
            );
        }
        // The station's own current slot: the frontend draws the live day's
        // line only up to it. A past day is complete, so its line runs the
        // whole way.
        $nb = one($db, "SELECT (CAST(strftime('%H','now','localtime') AS INT) * 60 "
                     . "+ CAST(strftime('%M','now','localtime') AS INT)) AS s");
        $nowSlot = ($isToday && $mode !== 'week') ? (int)($nb['s'] ?? 1439) : 1439;
        $rangeStart = $hours <= 1 ? max(0, $nowSlot - 59)
                    : ($hours <= 12 ? max(0, $nowSlot - 719) : 0);
        $rangeEnd = $hours <= 12 ? $nowSlot : 1439;
        birdnetRespond($db, $educatorScope, [
            'days'     => $days,
            'hours'    => $hours,
            'mode'     => $mode,
            'date'     => $day,
            'station_date' => $ctx['today'],
            'is_today' => $isToday,
            'slots'    => 1440,
            'today'    => $today,
            'avg'      => $avg,
            'now_slot' => $nowSlot,
            'now_hour' => intdiv($nowSlot, 60),
            'range_start_slot' => $rangeStart,
            'range_end_slot' => $rangeEnd,
            'as_of'    => date('c'),
        ]);
        break;
    }

    case 'overview': {
        // Everything the stats page draws, for the picked window or one
        // &date. Counts stay split by station; a row's station is the block
        // its detection_id falls in (see avian_place_rows_sql).
        $hours = max(1, min(1000000, (int)($_GET['hours'] ?? 24)));
        $ctx = dateContext($db, $educatorScope);
        if (isset($_GET['date'])) {
            $window = [
                'where' => "Date = :day AND DATETIME(Date||' '||Time) <= DATETIME(:anchor)",
                'bind' => [':day' => $ctx['date'], ':anchor' => $ctx['anchor']],
                'window_start' => $ctx['date'] . ' 00:00:00',
            ];
            $maxDays = 1;
        } else {
            $window = recentWindow($db, $hours, $ctx, $RESET_AT_MIDNIGHT, $educatorScope !== null);
            $maxDays = max(1, intdiv($hours, 24));
        }
        $names = avian_source_names($places);
        $src = 'detection_id/1000000000000';
        $from = "FROM detections WHERE {$window['where']}";
        $minutes = $days = array_fill_keys($names, []);
        $species = [];
        foreach (rows($db, "SELECT $src AS src, COUNT(DISTINCT Date) AS n, MIN(Date) AS first $from GROUP BY src", $window['bind']) as $r) {
            // Days this station was listening, so a late start does not flatten its average.
            $days[$names[(int)$r['src']]] = min($maxDays, (int)$r['n']);
            $firstDay = min($firstDay ?? $r['first'], $r['first']);
        }
        foreach (rows($db, "SELECT $src AS src, CAST(substr(Time,1,2) AS INT)*60 + CAST(substr(Time,4,2) AS INT) AS m, "
            . "COUNT(*) AS n $from GROUP BY src, m ORDER BY m", $window['bind']) as $r) {
            $minutes[$names[(int)$r['src']]][] = [(int)$r['m'], (int)$r['n']];
        }
        foreach (rows($db, "SELECT $src AS src, Sci_Name AS sci, MAX(Com_Name) AS com, CAST(substr(Time,1,2) AS INT) AS h, "
            . "COUNT(*) AS n $from GROUP BY src, sci, h", $window['bind']) as $r) {
            $name = $names[(int)$r['src']];
            $species[$r['sci']] ??= ['sci' => $r['sci'], 'com' => $r['com'], 'hours' => [], 'first' => []];
            $species[$r['sci']]['hours'][$name] ??= array_fill(0, 24, 0);
            if ((int)$r['h'] < 24) $species[$r['sci']]['hours'][$name][(int)$r['h']] = (int)$r['n'];
        }
        foreach (rows($db, "SELECT $src AS src, Sci_Name AS sci, MIN(Date||' '||Time) AS first FROM detections GROUP BY src, sci") as $r) {
            if (isset($species[$r['sci']])) $species[$r['sci']]['first'][$names[(int)$r['src']]] = $r['first'];
        }
        birdnetRespond($db, $educatorScope, [
            'hours' => $hours,
            'date' => isset($_GET['date']) ? $ctx['date'] : null,
            'station_date' => $ctx['today'],
            'window_start' => $window['window_start'],
            'stations' => $names,
            'days' => array_map(fn($n) => $n ?: 0, $days),
            'minutes' => $minutes,
            'species' => array_values($species),
            // One calendar day that is still running ends at this minute.
            'until' => isset($_GET['date']) && $ctx['is_today']
                ? (int)substr($ctx['anchor'], 11, 2) * 60 + (int)substr($ctx['anchor'], 14, 2) : null,
            'sun' => averageSunTimes($db, $places, $window['window_start'] !== null
                ? substr($window['window_start'], 0, 10) : ($firstDay ?? $ctx['date']), $ctx['date']),
            'as_of' => date('c'),
        ]);
        break;
    }

    case 'hourly': {
        // Species-by-hour ledger for one calendar day (the station's local
        // date): the day's top species, each with per-hour detection counts.
        // Hours with no rows are absent - the frontend backfills zeros, same
        // convention as timeseries. Powers the hourly tab on the stats view.
        // "Today" comes from SQLite's localtime, the same clock the rows
        // were written against and the same one the rhythm query uses.
        // PHP's date() follows date.timezone, which on a stock Pi is UTC:
        // taking today from there puts a US station a day ahead every
        // evening and the ledger reads empty.
        $ctx = dateContext($db, $educatorScope);
        $today = $ctx['today'];
        $date = $ctx['date'];
        $limit = max(1, min(30, (int)($_GET['limit'] ?? 15)));
        $rs = rows($db,
          "WITH top AS ( "
        . "  SELECT Sci_Name FROM detections WHERE Date = :d "
        . "  GROUP BY Sci_Name ORDER BY COUNT(*) DESC, Sci_Name ASC LIMIT :lim "
        . ") "
        . "SELECT d.Sci_Name AS sci, d.Com_Name AS com, "
        . "       CAST(strftime('%H', d.Time) AS INT) AS hour, COUNT(*) AS n "
        . "FROM detections d JOIN top ON top.Sci_Name = d.Sci_Name "
        . "WHERE d.Date = :d GROUP BY d.Sci_Name, hour",
          [':d' => $date, ':lim' => $limit]
        );
        // Pivot to one entry per species, ordered by the day's total.
        $species = [];
        foreach ($rs as $r) {
            $sci = $r['sci'];
            if (!isset($species[$sci])) {
                $species[$sci] = ['sci' => $sci, 'com' => $r['com'], 'total' => 0, 'hours' => []];
            }
            $species[$sci]['hours'][] = ['hour' => (int)$r['hour'], 'n' => (int)$r['n']];
            $species[$sci]['total'] += (int)$r['n'];
        }
        $species = array_values($species);
        usort($species, function ($a, $b) {
            return $b['total'] <=> $a['total'] ?: strcmp($a['sci'], $b['sci']);
        });
        birdnetRespond($db, $educatorScope, [
            'date'    => $date,
            'station_date' => $today,
            'is_today' => $date === $today,
            'anchor_hour' => $date === $today
                ? (int)(one($db, "SELECT CAST(strftime('%H','now','localtime') AS INT) AS h")['h'] ?? 23)
                : 23,
            'species' => $species,
            'as_of'   => date('c'),
        ]);
        break;
    }

    default:
        http_response_code(404);
        birdnetRespond($db, $educatorScope, ['error' => 'unknown action']);
}
