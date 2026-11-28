// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { chatServer } from './http.mjs'
import { respond } from './respond.mjs'

test('the SDK loads and the app serves its editable page and validates prompts', async () => {
  assert.equal(typeof respond, 'function')
  const app = chatServer((instructions, message) => instructions.trim() + ' ' + message)
  app.listen(0, '127.0.0.1'); await once(app,'listening')
  const url = 'http://127.0.0.1:' + app.address().port
  try {
    assert.match(await (await fetch(url)).text(), /<textarea/)
    assert.equal((await fetch(url + '/chat', {method:'POST',body:'bad'})).status,415)
    const post = message => fetch(url+'/chat', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({message})})
    assert.equal((await post(' ')).status,400)
    assert.match((await(await post('Hello')).json()).answer,/Hello$/)
  } finally { await new Promise(done => app.close(done)) }
})
