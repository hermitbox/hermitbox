// SPDX-License-Identifier: Apache-2.0
/** A real SDK handle backed by a local HTTP peer; record all file paths the model requested. */
import { Hermitbox } from '../src/index.ts'

export async function readableBox(content: string) {
  const paths: string[] = []
  const box = await new Hermitbox({
    url: 'http://control.test',
    key: 'fixture',
    fetch: (async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/v1/sandboxes/box')
        return Response.json({
          id: 'box',
          state: 'sleeping',
          isolation: 'process',
        })
      if (url.pathname !== '/v1/sandboxes/box/data/content')
        throw new Error('Unexpected sandbox request')
      paths.push(url.searchParams.get('path') ?? '')
      return new Response(content)
    }) as typeof fetch,
  }).sandbox('box', { wake: false })
  return { box, paths }
}
