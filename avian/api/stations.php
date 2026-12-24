<?php
declare(strict_types=1);

// Other stations copied onto this one by avian/scripts/station_mirror.py.
// Library only: Caddy does not publish this file. A station without
// stations.json has nothing to choose from and ignores ?place=.

function avian_stations_root(): string {
    $override = getenv('AVIAN_STATIONS_ROOT');
    return PHP_SAPI !== 'fpm-fcgi' && is_string($override) && $override !== ''
        ? rtrim($override, '/') : '/var/lib/avian-visitors/stations';
}

/** @return array{home:string,mirrors:list<string>}|null Only mirrors that hold data. */
function avian_stations(): ?array {
    $root = avian_stations_root();
    $raw = @file_get_contents("$root/stations.json", false, null, 0, 8192);
    $config = is_string($raw) ? json_decode($raw, true) : null;
    $name = '/\A[a-z]{1,24}\z/D';
    if (!is_array($config) || !is_string($config['home'] ?? null) || !is_array($config['mirrors'] ?? null)
        || preg_match($name, $config['home']) !== 1) return null;
    $mirrors = [];
    foreach (array_keys($config['mirrors']) as $mirror) {
        if (is_string($mirror) && preg_match($name, $mirror) === 1 && $mirror !== 'all'
            && $mirror !== $config['home'] && is_file("$root/$mirror/birds.db")) $mirrors[] = $mirror;
    }
    return ['home' => $config['home'], 'mirrors' => $mirrors];
}

/** What the page's station switch may offer, or null on a lone station. */
function avian_places_public(): ?array {
    $stations = avian_stations();
    return $stations === null ? null
        : ['home' => $stations['home'], 'available' => array_merge([$stations['home']], $stations['mirrors'])];
}

/**
 * The stations one request reads, this one first. Listening periods belong to
 * this station alone, so `edu` always wins. Null means the place is unknown.
 * @return list<array{home:bool,db:string,by_date:string,conf:string}>|null
 */
function avian_place_sources(array $query): ?array {
    $home = [
        'home' => true,
        'db' => educator_birds_db_path(),
        'by_date' => dirname(__DIR__, 3) . '/BirdSongs/Extracted/By_Date',
        'conf' => '/etc/birdnet/birdnet.conf',
    ];
    $place = $query['place'] ?? null;
    if ($place === null || array_key_exists('edu', $query)) return [$home];
    $stations = avian_stations();
    if ($stations === null || $place === $stations['home']) return [$home];
    $root = avian_stations_root();
    $mirrors = [];
    foreach ($stations['mirrors'] as $name) {
        $mirrors[$name] = [
            'home' => false,
            'db' => "$root/$name/birds.db",
            'by_date' => "$root/$name/By_Date",
            'conf' => "$root/$name/station.conf",
        ];
    }
    if ($place === 'all') return array_merge([$home], array_values($mirrors));
    return is_string($place) && isset($mirrors[$place]) ? [$mirrors[$place]] : null;
}

/** The station name of each of a request's sources; one empty name on a lone station. */
function avian_source_names(array $sources): array {
    $stations = avian_stations();
    if ($stations === null) return [''];
    return count($sources) > 1 ? array_merge([$stations['home']], $stations['mirrors'])
        : [$sources[0]['home'] ? $stations['home'] : (string)$_GET['place']];
}

/** Attach every source after the first. Call before the read transaction starts. */
function avian_place_attach(SQLite3 $db, array $sources): void {
    foreach (array_slice($sources, 1) as $index => $source) {
        $statement = $db->prepare("ATTACH DATABASE :path AS place$index");
        $statement->bindValue(':path', $source['db'], SQLITE3_TEXT);
        $statement->execute()->finalize();
    }
}

/** The rows of every source as one FROM item. Other stations' ids are moved clear of this one's. */
function avian_place_rows_sql(array $sources): string {
    $columns = 'Date,Time,Sci_Name,Com_Name,Confidence,Lat,Lon,Cutoff,Week,Sens,Overlap,File_Name';
    $parts = ["SELECT rowid AS detection_id,$columns FROM main.detections"];
    foreach (array_keys(array_slice($sources, 1)) as $index) {
        $parts[] = 'SELECT rowid+' . (($index + 1) * 1000000000000) . " AS detection_id,$columns "
            . "FROM place$index.detections";
    }
    return '(' . implode(' UNION ALL ', $parts) . ')';
}

/** The newest of several clips, going by the date and time in their names. */
function avian_newest_clip(array $paths): ?string {
    $newest = null;
    $newestAt = '';
    foreach ($paths as $path) {
        if (!is_string($path)) continue;
        $at = preg_match('/(\d{4}-\d{2}-\d{2})-birdnet-.*?(\d{2}:\d{2}:\d{2})/', basename($path), $match) === 1
            ? "$match[1] $match[2]" : basename(dirname($path, 2));
        if ($newest === null || $at > $newestAt) [$newest, $newestAt] = [$path, $at];
    }
    return $newest;
}
