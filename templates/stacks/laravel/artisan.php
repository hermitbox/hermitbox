#!/usr/bin/env php
<?php
// SPDX-License-Identifier: Apache-2.0
use Symfony\Component\Console\Input\ArgvInput;

define('LARAVEL_START', microtime(true));
require __DIR__.'/vendor/autoload.php';
exit((require __DIR__.'/bootstrap/app.php')->handleCommand(new ArgvInput()));
