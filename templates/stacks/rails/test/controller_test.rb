# SPDX-License-Identifier: Apache-2.0
require 'securerandom'
ENV['RAILS_ENV'] = 'test'
ENV['SECRET_KEY_BASE'] ||= SecureRandom.hex(64)
require_relative '../config/environment'
require 'minitest/autorun'
require 'rack/mock'

class GreetingsTest < Minitest::Test
  def test_the_root_route_and_a_missing_route
    app = Rack::MockRequest.new(Rails.application)
    response = app.get('/', 'HTTP_HOST' => 'localhost')
    assert_equal 200, response.status
    assert_equal({ 'message' => 'Welcome to hermitbox' }, JSON.parse(response.body))
    assert_equal 404, app.get('/missing', 'HTTP_HOST' => 'localhost').status
  end
end
