<?php
// SPDX-License-Identifier: Apache-2.0
use Illuminate\Foundation\Application;

return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(api: __DIR__.'/../routes/api.php', apiPrefix: '')
    ->withMiddleware()
    ->withExceptions()
    ->create();
