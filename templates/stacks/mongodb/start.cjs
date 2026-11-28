// SPDX-License-Identifier: Apache-2.0
const project = require('./server.cjs')
project.run(uri => connect(uri), project.preview)
