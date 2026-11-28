# SPDX-License-Identifier: Apache-2.0
defmodule Hermitbox.Application do
  use Application

  @impl true
  def start(_type, _args) do
    children = [{Phoenix.PubSub, name: Hermitbox.PubSub}, HermitboxWeb.Endpoint]
    Supervisor.start_link(children, strategy: :one_for_one, name: Hermitbox.Supervisor)
  end
end
