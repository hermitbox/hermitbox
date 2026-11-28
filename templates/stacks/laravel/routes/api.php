<?php
// SPDX-License-Identifier: Apache-2.0
use App\Http\Controllers\GreetingController;
use Illuminate\Support\Facades\Route;

Route::get('/', GreetingController::class);
