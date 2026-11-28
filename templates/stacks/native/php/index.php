<?php
// SPDX-License-Identifier: Apache-2.0
declare(strict_types=1);

function projectMessage(): array
{
    return ['message' => 'Ready to edit'];
}

if (PHP_SAPI === 'cli-server') {
    if (parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH) !== '/' || $_SERVER['REQUEST_METHOD'] !== 'GET') {
        http_response_code(404);
        return;
    }
    header('Content-Type: application/json');
    echo json_encode(projectMessage(), JSON_THROW_ON_ERROR);
}
