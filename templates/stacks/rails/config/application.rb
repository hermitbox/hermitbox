# SPDX-License-Identifier: Apache-2.0
require_relative 'boot'
require 'rails'
require 'action_controller/railtie'

module ReadyApi
  class Application < Rails::Application
    config.load_defaults 8.1
    config.api_only = true
    config.eager_load = Rails.env.production?
    config.enable_reloading = Rails.env.development?
    config.file_watcher = ActiveSupport::FileUpdateChecker
    if (host = ENV['HERMITBOX_PREVIEW_HOST'])
      config.hosts.concat(['localhost', '127.0.0.1', host])
    end
  end
end
