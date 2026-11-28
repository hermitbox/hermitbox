// SPDX-License-Identifier: Apache-2.0
const { strict: assert } = require('node:assert')
const project = require('./server.cjs')
;(async () => {
  await project.run(uri => connect(uri), async db => {
    assert.equal(JSON.stringify((await project.query(db)).rows), JSON.stringify([
      { item: 'apples', quantity: 3 }, { item: 'pears', quantity: 5 },
    ]))
    await db.getCollection('inventory').updateOne({ _id: 'pears' }, { $set: { quantity: 8 } })
    await db.getCollection('inventory').deleteOne({ _id: 'apples' })
  })
  await project.run(uri => connect(uri), async db => {
    assert.equal(JSON.stringify((await project.query(db)).rows), JSON.stringify([{ item: 'pears', quantity: 8 }]))
  })
})()
