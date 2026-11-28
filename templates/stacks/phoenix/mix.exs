# SPDX-License-Identifier: Apache-2.0
defmodule Hermitbox.MixProject do
  use Mix.Project

  def project do
    [
      app: :hermitbox,
      version: "0.1.0",
      elixir: "~> 1.20",
      releases: [hermitbox: [cookie: ""]],
      start_permanent: Mix.env() == :prod,
      listeners: [Phoenix.CodeReloader],
      deps: [{:phoenix, "1.8.17"}, {:bandit, "1.15.0"}, {:jason, "1.4.5"}]
    ]
  end

  def application do
    [mod: {Hermitbox.Application, []}, extra_applications: [:logger, :crypto]]
  end
end
