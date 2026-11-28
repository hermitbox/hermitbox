# SPDX-License-Identifier: Apache-2.0
require_relative 'message'
abort('unexpected project response') unless ProjectMessage.read == { message: 'Ready to edit' }
