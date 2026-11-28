# SPDX-License-Identifier: Apache-2.0
import Config

config :hermitbox, HermitboxWeb.Endpoint,
  adapter: Bandit.PhoenixAdapter,
  code_reloader: config_env() == :dev,
  pubsub_server: Hermitbox.PubSub,
  render_errors: [formats: [json: HermitboxWeb.ErrorJSON], layout: false]
