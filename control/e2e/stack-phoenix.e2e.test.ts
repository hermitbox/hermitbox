// SPDX-License-Identifier: AGPL-3.0-only
/** Phoenix reloads its application controller behind both public preview URLs. */
import { expect, test } from 'bun:test'
import { StatusCodes } from 'http-status-codes'
import { builtinTemplate } from '../../cli/src/builtin-template.ts'
import { MINUTE_MS } from '../src/durations.ts'
import { withStackDeployment } from './stack-deployment.ts'
import { until } from './waits.ts'

test(
  'Phoenix serves its API controller and reloads edits on both previews',
  async () => {
    const plan = builtinTemplate('phoenix')
    if (!plan?.from || !plan.preview) throw new Error('Missing Phoenix project')
    const { port } = plan.preview
    await withStackDeployment({ allowedImages: [plan.from] }, async (c) => {
      const box = await c.sdk.sandbox({ template: 'phoenix' })
      if (!box.previewUrl) throw new Error('Missing Phoenix preview')
      const alias = new URL(`/sandboxes/${box.id}/ports/${port}/`, c.origin)
      const urls = [box.previewUrl, alias.href]
      for (const url of urls) {
        const response = await c.app(url)
        expect(response.status).toBe(StatusCodes.OK)
        expect(await response.json()).toEqual({
          message: 'Welcome to hermitbox',
        })
      }
      const release = await box.run([
        'sh',
        '-ec',
        `test ! -s _build/prod/rel/hermitbox/releases/COOKIE
log=$(mktemp)
export PHX_SERVER=true PORT=3001
export ERL_AFLAGS="-eval 'io:format(\\"HERMITBOX_NODE=~p~n\\",[node()]).'"
_build/prod/rel/hermitbox/bin/hermitbox start >"$log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" || true; rm -f "$log"' EXIT
for attempt in $(seq 60); do
  if grep -qx 'HERMITBOX_NODE=nonode@nohost' "$log" && response=$(wget -Y off -q -O - "http://127.0.0.1:$PORT/"); then
    printf '%s' "$response"
    exit 0
  fi
  kill -0 "$pid"
  sleep 0.25
done
exit 1`,
      ])
      expect(release.code).toBe(0)
      expect(JSON.parse(release.stdout)).toEqual({
        message: 'Welcome to hermitbox',
      })
      const file = 'lib/hermitbox_web/greeting_controller.ex'
      const source = await box.read(file)
      await box.write(
        file,
        source.replace('Welcome to hermitbox', 'Edited Phoenix route'),
      )
      for (const url of urls) {
        await until('Phoenix controller reloads', async () => {
          const response = await c.app(url)
          return (
            response.ok &&
            (await response.json()).message === 'Edited Phoenix route'
          )
        })
      }
    })
  },
  10 * MINUTE_MS,
)
