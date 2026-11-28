<?php
// SPDX-License-Identifier: Apache-2.0
use Illuminate\Contracts\Http\Kernel;
use Illuminate\Http\Request;

try {
    require __DIR__.'/../vendor/autoload.php';
    $app = require __DIR__.'/../bootstrap/app.php';
    $kernel = $app->make(Kernel::class);
    foreach (['/' => 200, '/missing' => 404] as $path => $status) {
        $request = Request::create($path, 'GET', server: ['HTTP_ACCEPT' => 'application/json']);
        $response = $kernel->handle($request);
        try {
            if ($response->getStatusCode() !== $status) {
                throw new RuntimeException("Unexpected status for $path: ".$response->getStatusCode());
            }
            if ($path === '/' && json_decode($response->getContent(), true, flags: JSON_THROW_ON_ERROR) !== ['message' => 'Welcome to hermitbox']) {
                throw new RuntimeException('Unexpected greeting from the Laravel controller');
            }
        } finally {
            $kernel->terminate($request, $response);
        }
    }
} catch (Throwable $failure) {
    fwrite(STDERR, $failure->getMessage().PHP_EOL);
    exit(1);
}
echo "Laravel API routes passed.\n";
