# SPDX-License-Identifier: Apache-2.0
import Config

config :hermitbox, HermitboxWeb.Endpoint,
  http: [ip: {127, 0, 0, 1}, port: String.to_integer(System.get_env("PORT", "3000"))],
  secret_key_base: System.get_env("SECRET_KEY_BASE") || Base.encode64(:crypto.strong_rand_bytes(64))

if System.get_env("PHX_SERVER") == "true" do
  config :hermitbox, HermitboxWeb.Endpoint, server: true
end
