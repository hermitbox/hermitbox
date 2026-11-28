# SPDX-License-Identifier: Apache-2.0
defmodule HermitboxWeb.Endpoint do
  use Phoenix.Endpoint, otp_app: :hermitbox

  if code_reloading? do
    plug Phoenix.CodeReloader
  end

  plug HermitboxWeb.Router
end
