# Rails API

Edit `app/controllers/greetings_controller.rb` to change `GET /`. Rails reloads the controller on the next request in development. Start the API with `bundle exec rackup -s webrick -o 127.0.0.1 -p 3000`.

Run `bundle exec ruby test/controller_test.rb` to test the routes and `bundle exec ruby bin/rails zeitwerk:check` to check application loading. To serve in production, set `RAILS_ENV=production` and `SECRET_KEY_BASE`, then use the same rackup command.
