# SPDX-License-Identifier: Apache-2.0
defmodule HermitboxWeb.GreetingTest do
  use ExUnit.Case, async: true
  import Phoenix.ConnTest

  @endpoint HermitboxWeb.Endpoint

  test "the API responds with its JSON greeting" do
    conn = get(build_conn(), "/")
    assert json_response(conn, 200) == %{"message" => "Welcome to hermitbox"}
  end

  test "an unknown route returns 404" do
    conn = get(build_conn(), "/missing")
    assert json_response(conn, 404) == %{"error" => "Not Found"}
  end
end
