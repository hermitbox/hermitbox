// SPDX-License-Identifier: Apache-2.0
import { execFile } from 'node:child_process'

export function respond(modelURL, instructions, message, signal) {
  return new Promise((resolve,reject) => {
    const child = execFile('/data/.venv/bin/python', ['flow.py'], {signal, maxBuffer:131072}, (error,stdout) => {
      if (error) { reject(Error('The local CrewAI flow failed.')); return }
      try { resolve(JSON.parse(stdout).answer) }
      catch { reject(Error('The local CrewAI flow returned an invalid answer.')) }
    })
    child.stdin.on('error',reject)
    child.stdin.end(JSON.stringify({model_url:modelURL,instructions,message}))
  })
}
