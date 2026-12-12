<?php
function unique_ids(array $ids): array {
    $out = [];
    foreach ($ids as $id) {
        if (!in_array($id, $out, true)) $out[] = $id;
    }
    return $out;
}
$ids = array_merge(range(0, 4000), range(0, 4000));
$total = 0;
for ($i = 0; $i < 25; $i++) $total += count(unique_ids($ids));
echo $total, PHP_EOL;
