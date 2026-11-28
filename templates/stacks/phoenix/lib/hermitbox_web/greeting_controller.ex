# SPDX-License-Identifier: Apache-2.0
defmodule HermitboxWeb.GreetingController do
  use Phoenix.Controller, formats: [:json]

  def show(conn, _params), do: json(conn, %{message: "Welcome to hermitbox"})
end
