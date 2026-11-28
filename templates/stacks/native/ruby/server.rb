# SPDX-License-Identifier: Apache-2.0
require 'json'
require 'webrick'

server = WEBrick::HTTPServer.new(BindAddress: '127.0.0.1', Port: Integer(ENV.fetch('PORT', '3000')))
server.mount_proc('/') do |request, response|
  if request.path == '/' && request.request_method == 'GET'
    load File.expand_path('message.rb', __dir__)
    response['Content-Type'] = 'application/json'
    response.body = JSON.generate(ProjectMessage.read)
  else
    response.status = 404
  end
end
%w[INT TERM HUP].each { |signal| trap(signal) { server.shutdown } }
server.start
