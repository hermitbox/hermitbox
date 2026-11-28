// SPDX-License-Identifier: Apache-2.0
import express from 'express'

export function listen(port, host) {
  const app = express()
  app.get('/', (_request, response) => response.json({ message: 'Welcome to hermitbox' }))
  return app.listen(port, host)
}
