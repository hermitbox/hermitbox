# Laravel API

Edit `app/Http/Controllers/GreetingController.php` to change `GET /`, or add endpoints in `routes/api.php`. Run `php artisan serve --host=127.0.0.1 --port=3000` to start the development server. PHP loads controller edits on the next request.

Run `php .hermitbox/composer.phar --no-plugins test` to exercise the HTTP kernel. Run `APP_ENV=production php .hermitbox/composer.phar --no-plugins build` to cache the Laravel application for deployment. Run `php artisan optimize:clear` before returning to development after a production build.
