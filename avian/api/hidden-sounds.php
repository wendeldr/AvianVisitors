<?php
declare(strict_types=1);

// Sounds the owner has switched off for everyone who opens the site. Their
// detections stay in the database; the pages just leave them out.
// Library only: Caddy does not publish this file. The list is changed from
// the admin page through menu.php?action=shown.
//
// One model label per line, such as "Engine" or "Cardinalis cardinalis".

require_once __DIR__ . '/stations.php';

function avian_hidden_path(): string {
    $override = getenv('AVIAN_HIDDEN_SOUNDS');
    return PHP_SAPI !== 'fpm-fcgi' && is_string($override) && $override !== ''
        ? $override : '/var/lib/avian-visitors/hidden-sounds.txt';
}

/** @return list<string> */
function avian_hidden_parse(string $text): array {
    $names = array_map('trim', explode("\n", $text));
    return array_values(array_unique(array_filter($names, fn($name) => $name !== '' && $name[0] !== '#')));
}

/** @return list<string> Nothing is hidden while the list is missing. */
function avian_hidden_sounds(): array {
    return avian_hidden_parse((string)@file_get_contents(avian_hidden_path()));
}

/** Returns false when this station has no list it can write. */
function avian_hidden_set(string $sci, bool $hidden): bool {
    $file = @fopen(avian_hidden_path(), 'r+');
    if (!$file) return false;
    try {
        if (!flock($file, LOCK_EX)) return false;
        $names = array_values(array_diff(avian_hidden_parse((string)stream_get_contents($file)), [$sci]));
        if ($hidden) $names[] = $sci;
        sort($names);
        $text = $names ? implode("\n", $names) . "\n" : '';
        return rewind($file) && fwrite($file, $text) === strlen($text)
            && ftruncate($file, strlen($text)) && fflush($file);
    } finally {
        fclose($file);
    }
}

/** @return array<string,array{type:string,com:string}> The model's labels that are not birds. */
function avian_nonbird_labels(): array {
    $labels = [];
    $lines = @file(dirname(__DIR__) . '/nonbird.txt', FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES);
    foreach ($lines ?: [] as $line) {
        if ($line[0] === '#') continue;
        $parts = explode('|', $line);
        if (($parts[1] ?? '') !== '') $labels[$parts[1]] = ['type' => $parts[0], 'com' => $parts[2] ?? $parts[1]];
    }
    return $labels;
}

/**
 * Everything any station has heard, plus the general sounds (engines, voices)
 * whether heard or not, and whatever is already hidden.
 * @return list<array{sci:string,com:string,kind:string,n:int,shown:bool}>
 */
function avian_sound_list(): array {
    $sources = avian_place_sources(['place' => 'all']);
    $nonbird = avian_nonbird_labels();
    $hidden = array_flip(avian_hidden_sounds());
    $heard = [];
    foreach ($nonbird as $sci => $label) if ($label['type'] === 'sound') $heard[$sci] = [$label['com'], 0];
    foreach (array_keys($hidden) as $sci) $heard[$sci] ??= [$nonbird[$sci]['com'] ?? (string)$sci, 0];
    $db = new SQLite3($sources[0]['db'], SQLITE3_OPEN_READONLY);
    $db->enableExceptions(true);
    $db->busyTimeout(2000);
    avian_place_attach($db, $sources);
    $result = $db->query('SELECT Sci_Name AS sci, MAX(Com_Name) AS com, COUNT(*) AS n FROM '
        . avian_place_rows_sql($sources) . ' GROUP BY Sci_Name');
    while ($row = $result->fetchArray(SQLITE3_ASSOC)) {
        $heard[$row['sci']] = [$nonbird[$row['sci']]['com'] ?? $row['com'], (int)$row['n']];
    }
    $db->close();
    $list = [];
    foreach ($heard as $sci => [$com, $n]) {
        $list[] = ['sci' => (string)$sci, 'com' => $com, 'kind' => isset($nonbird[$sci]) ? 'other' : 'bird',
            'n' => $n, 'shown' => !isset($hidden[$sci])];
    }
    return $list;
}
