<?php
// SPDX-License-Identifier: Apache-2.0
namespace App\Http\Controllers;

use Illuminate\Http\JsonResponse;

class GreetingController
{
    public function __invoke(): JsonResponse
    {
        return response()->json(['message' => 'Welcome to hermitbox']);
    }
}
