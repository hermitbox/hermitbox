# SPDX-License-Identifier: Apache-2.0
class GreetingsController < ActionController::API
  def show
    render json: { message: 'Welcome to hermitbox' }
  end
end
