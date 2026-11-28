# SPDX-License-Identifier: Apache-2.0
defmodule HermitboxWeb.Router do
  use Phoenix.Router
  import Phoenix.Controller, only: [accepts: 2]

  pipeline :api do
    plug :accepts, ["json"]
  end

  scope "/", HermitboxWeb do
    pipe_through :api
    get "/", GreetingController, :show
  end
end
