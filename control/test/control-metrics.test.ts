// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Exercise Prometheus scraping through the real operator listener and the public request router. */

import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { StatusCodes } from 'http-status-codes'
import { enrollNode, hasDatabase } from './nodes.ts'
import { apiKey, operatorToken, withControl } from './running-control.ts'

const headers = { authorization: `Bearer ${operatorToken}` }

test.skipIf(!hasDatabase)(
  'operators can scrape bounded request, latency and pool metrics',
  async () => {
    await withControl(async (control) => {
      const scrape = new URL('metrics', control.operatorUrl)
      expect((await fetch(scrape)).status).toBe(StatusCodes.UNAUTHORIZED)
      expect((await fetch(new URL('metrics', control.apiUrl))).status).toBe(
        StatusCodes.NOT_FOUND,
      )
      const ids = ['first-private-sandbox', 'second-private-sandbox']
      for (const id of ids) {
        const url = new URL(
          `v1/sandboxes/${id}?token=private-query`,
          control.apiUrl,
        )
        expect((await fetch(url)).status).toBe(StatusCodes.UNAUTHORIZED)
      }
      expect(
        (
          await fetch(new URL('fleet/v1/nodes', control.operatorUrl), {
            headers,
          })
        ).status,
      ).toBe(StatusCodes.OK)
      const response = await fetch(scrape, { headers })
      expect(response.status).toBe(StatusCodes.OK)
      expect(response.headers.get('content-type')).toContain('text/plain')
      const metrics = await response.text()
      for (const privateValue of [...ids, 'private-query', operatorToken])
        expect(metrics).not.toContain(privateValue)
      expect(metrics).toMatch(
        /hermitbox_control_http_requests_total\{[^}]*route="\/v1\/sandboxes\/:id"[^}]*\} 2\n/,
      )
      expect(metrics).toMatch(
        /hermitbox_control_http_requests_total\{[^}]*route="\/fleet\/v1\/nodes"[^}]*\} 1\n/,
      )
      expect(metrics).toMatch(
        /hermitbox_control_http_requests_total\{[^}]*status="401"[^}]*\} 2\n/,
      )
      expect(metrics).toMatch(
        /hermitbox_control_http_request_duration_seconds_count\{[^}]*route="\/v1\/sandboxes\/:id"[^}]*\} 2\n/,
      )
      expect(metrics).toMatch(
        /hermitbox_control_db_pool_waiting\{pool="queries"\} 0\n/,
      )
      expect(metrics).toMatch(
        /hermitbox_control_db_pool_waiting\{pool="locks"\} 0\n/,
      )
      expect(metrics).toMatch(
        /hermitbox_control_db_pool_waiting\{pool="templates"\} 0\n/,
      )
    })
  },
)

test.skipIf(!hasDatabase)(
  'placement refusals, queued archive work and store lease state reach the scrape',
  async () => {
    await withControl(async (control) => {
      const created = await fetch(new URL('v1/sandboxes', control.apiUrl), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ isolation: 'process' }),
      })
      expect(created.status).toBe(StatusCodes.SERVICE_UNAVAILABLE)
      const archive = crypto.randomUUID()
      await control.db.execute(sql`INSERT INTO fleet_archives(id,workload,purpose,epoch,status,consistency,captured_at)
      VALUES(${archive},'private-queued-workload','snapshot',1,'local','stopped',now())`)
      const scrape = async () => {
        const response = await fetch(new URL('metrics', control.operatorUrl), {
          headers,
        })
        expect(response.status).toBe(StatusCodes.OK)
        return response.text()
      }
      const node = await enrollNode(control.db, control.ca, 'metrics-node', {
        deployment: 'metrics',
      })
      const workload = 'private-leased-workload'
      await control.db.execute(sql`INSERT INTO fleet_placements(workload,node_id,epoch,state,region_key,memory_mb,cpu_millis,disk_gb)
        VALUES(${workload},${node.id},1,'placed','default',1,1,1)`)
      await control.db.execute(sql`INSERT INTO store_lease_placements(workload,node_id,epoch,generation,session)
        VALUES(${workload},${node.id},1,'fixture-generation','fixture-session')`)
      const pending = await scrape()
      expect(pending).toContain(
        'hermitbox_control_scheduler_decisions_total{outcome="refused"} 1\n',
      )
      expect(pending).toContain(
        'hermitbox_control_scheduler_refusals_total{reason="no_nodes"} 1\n',
      )
      expect(pending).toContain(
        'hermitbox_control_archive_upload_queue{state="local"} 1\n',
      )
      expect(pending).toContain(
        'hermitbox_control_store_leases{state="attached"} 1\n',
      )
      expect(pending).not.toContain('private-queued-workload')
      await control.db.execute(
        sql`UPDATE fleet_archives SET status='ready' WHERE id=${archive}`,
      )
      await control.db.execute(sql`INSERT INTO store_lease_fences(workload,node_id,epoch,generation)
        VALUES(${workload},${node.id},1,'fixture-generation')`)
      const changed = await scrape()
      expect(changed).toContain(
        'hermitbox_control_store_leases{state="attached"} 0\n',
      )
      expect(changed).toContain(
        'hermitbox_control_store_leases{state="fenced"} 1\n',
      )
      expect(changed).toContain(
        'hermitbox_control_archive_upload_queue{state="local"} 0\n',
      )
      expect(changed).not.toContain(workload)
    })
  },
)

test.skipIf(!hasDatabase)(
  'both control listeners correlate errors with their caller trace',
  async () => {
    await withControl(async (control) => {
      const caller = '8a3b921fa8bd682ca08cd381bc085831'
      const parent = '5ec881eff25b011c'
      for (const url of [
        new URL('v1/sandboxes', control.apiUrl),
        new URL('metrics', control.operatorUrl),
      ]) {
        const response = await fetch(url, {
          headers: { traceparent: `00-${caller}-${parent}-01` },
        })
        expect(response.status).toBe(StatusCodes.UNAUTHORIZED)
        const returned = response.headers.get('traceparent')
        expect(returned).toMatch(new RegExp(`^00-${caller}-[a-f0-9]{16}-01$`))
        expect(returned?.split('-')[2]).not.toBe(parent)
      }
      for (const supplied of [
        undefined,
        '00-00000000000000000000000000000000-5ec881eff25b011c-01',
      ]) {
        const response = await fetch(new URL('v1/sandboxes', control.apiUrl), {
          headers: supplied ? { traceparent: supplied } : {},
        })
        const id = response.headers.get('traceparent')?.split('-')[1]
        expect(id).toMatch(/^[a-f0-9]{32}$/)
        expect(id).not.toBe('0'.repeat(32))
      }
    })
  },
)

test.skipIf(!hasDatabase)(
  'control flushes redacted HTTP spans to a configured OTLP receiver',
  async () => {
    const payloads: string[] = []
    const receiver = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        if (new URL(request.url).pathname !== '/v1/traces')
          return new Response(null, { status: 404 })
        payloads.push(await request.text())
        return Response.json({})
      },
    })
    try {
      const traceId = '818592c7d53ec24d7f688b3928c29581'
      const parent = 'c1f3d60349fdb019'
      await withControl(async (control) => {
        const result = await fetch(
          new URL(
            'v1/sandboxes/private-sandbox-id?private-query=1',
            control.apiUrl,
          ),
          {
            headers: {
              traceparent: `00-${traceId}-${parent}-01`,
              authorization: 'Bearer private-api-key',
            },
          },
        )
        expect(result.status).toBe(StatusCodes.UNAUTHORIZED)
      }, new URL('/v1/traces', receiver.url).href)
      const body = payloads.join('')
      expect(body).toContain(traceId)
      expect(body).toContain(parent)
      expect(body).toContain('hermitbox-control')
      expect(body).toContain('http.response.status_code')
      for (const sensitive of [
        'private-sandbox-id',
        'private-query',
        'private-api-key',
      ])
        expect(body).not.toContain(sensitive)
    } finally {
      receiver.stop(true)
    }
  },
)

test.skipIf(!hasDatabase)(
  'fleet doctor reads the running private control listener with no collector',
  async () => {
    await withControl(async (control) => {
      const child = Bun.spawn(
        [process.execPath, 'cli/src/main.ts', 'doctor', '--fleet', '--json'],
        {
          env: {
            ...process.env,
            HERMITBOX_OPERATOR_API: control.operatorUrl,
            HERMITBOX_OPERATOR_TOKEN: operatorToken,
          },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
      const [code, out, err] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect({ code, err }).toEqual({ code: 0, err: '' })
      expect(JSON.parse(out)).toMatchObject({
        healthy: true,
        signals: { fleetLedgerAvailable: 1, failedUploads: 0 },
        findings: [],
      })
      expect(out).not.toContain(operatorToken)
    })
  },
)
