<?php
// SPDX-License-Identifier: Apache-2.0
const COMPOSER_URL = 'https://getcomposer.org/download/2.11.3/composer.phar';
const COMPOSER_SHA256 = '04f8b003da4e3a2459056591fbfebd02b4dc3e5adeb158616b90cf55a65113ec';

$directory = __DIR__.'/.hermitbox';
$destination = $directory.'/composer.phar';
if (is_file($destination) && hash_file('sha256', $destination) === COMPOSER_SHA256) {
    exit(0);
}
if (!is_dir($directory) && !mkdir($directory, 0755, true) && !is_dir($directory)) {
    throw new RuntimeException('Cannot create the Composer directory');
}
$request = curl_init(COMPOSER_URL);
curl_setopt_array($request, [CURLOPT_RETURNTRANSFER => true, CURLOPT_FAILONERROR => true]);
$archive = curl_exec($request);
if ($archive === false) {
    throw new RuntimeException('Composer download failed: '.curl_error($request));
}
if (hash('sha256', $archive) !== COMPOSER_SHA256) {
    throw new RuntimeException('Composer download did not match the pinned SHA-256');
}
$temporary = tempnam($directory, 'composer-');
if ($temporary === false) {
    throw new RuntimeException('Cannot create a temporary Composer file');
}
try {
    if (file_put_contents($temporary, $archive) !== strlen($archive) || !rename($temporary, $destination)) {
        throw new RuntimeException('Cannot install Composer');
    }
} finally {
    if (is_file($temporary)) {
        unlink($temporary);
    }
}
