<?php
// SPDX-License-Identifier: Apache-2.0
declare(strict_types=1);

require __DIR__ . '/public/index.php';
if (projectMessage() !== ['message' => 'Ready to edit']) {
    throw new RuntimeException('Unexpected project response');
}
