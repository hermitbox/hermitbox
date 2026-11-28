# Phoenix API

Edit `lib/hermitbox_web/greeting_controller.ex` to change the response to `GET /`. Add endpoints in `lib/hermitbox_web/router.ex`. Run `mix phx.server` to start development. Phoenix recompiles edited modules on the next request.

Run `mix test` for the ExUnit HTTP checks. Build a standalone OTP release with `MIX_ENV=prod mix release --overwrite`, then run `PHX_SERVER=true _build/prod/rel/hermitbox/bin/hermitbox start`. The release runs as a single Erlang node with distribution disabled. Both servers read `PORT` and bind to loopback. For deployments that sign sessions or tokens, supply a persistent `SECRET_KEY_BASE`.
