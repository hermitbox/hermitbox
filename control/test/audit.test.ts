// SPDX-License-Identifier: AGPL-3.0-only
/** Verify audit provenance and privacy through the real authenticated public and operator listeners. */
import { expect, test } from 'bun:test'
import { sql } from 'drizzle-orm'
import { hasDatabase } from './nodes.ts'
import { apiKey, operatorToken, withControl } from './running-control.ts'

test.skipIf(!hasDatabase)(
  'audit records authenticated key, project, sandbox, result and direct peer without request secrets',
  async () => {
    await withControl(
      async (control) => {
        const send = (
          origin: string,
          path: string,
          key: string,
          method = 'GET',
          body?: unknown,
        ) =>
          fetch(new URL(path, origin), {
            method,
            headers: {
              authorization: `Bearer ${key}`,
              'content-type': 'application/json',
              'x-forwarded-for': '203.0.113.33',
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          })
        const created = await send(
          control.operatorUrl,
          '/operator/v1/projects',
          operatorToken,
          'POST',
          {
            name: 'Audit project',
            key: true,
          },
        )
        expect(created.status).toBe(201)
        const project = (await created.json()) as {
          id: string
          key: { id: string; key: string }
        }
        expect(project.key.id).toBeString()
        const made = await send(
          control.apiUrl,
          '/v1/sandboxes?untrusted=never-store-this',
          project.key.key,
          'POST',
          {
            image: 'alpine:3.22',
            isolation: 'container',
            start: false,
            secrets: { TOKEN: 'never-store-this-body' },
          },
        )
        // A fleet without nodes refuses placement, but preserves the admitted sandbox record.
        expect([201, 503]).toContain(made.status)
        const audit = await send(
          control.apiUrl,
          '/v1/audit?limit=100',
          project.key.key,
        )
        expect(audit.status).toBe(200)
        const text = await audit.text()
        for (const secret of [
          apiKey,
          operatorToken,
          project.key.key,
          'never-store-this',
          '203.0.113.33',
        ])
          expect(text).not.toContain(secret)
        const records = JSON.parse(text).events
        const create = records.find(
          (event: { route: string }) => event.route === '/v1/sandboxes',
        )
        expect(create).toMatchObject({
          actor: 'project_key',
          keyId: project.key.id,
          project: project.id,
          method: 'POST',
          status: made.status,
          source: '127.0.0.1',
        })
        expect(create.at).toBe(new Date(create.at).toISOString())
        expect(create.sandbox).toMatch(/^[0-9a-f-]{36}$/)
        expect(
          (
            await control.sandboxes.db.execute(
              sql`SELECT project FROM sandboxes WHERE id=${create.sandbox}`,
            )
          ).rows,
        ).toEqual([{ project: project.id }])
        const extra = await send(
          control.operatorUrl,
          '/fleet/v1/keys',
          operatorToken,
          'POST',
          {
            project: project.id,
            name: 'temporary',
          },
        )
        expect(extra.status).toBe(201)
        const extraKey = (await extra.json()).id
        const revoked = await send(
          control.operatorUrl,
          `/fleet/v1/keys/${extraKey}?project=${project.id}`,
          operatorToken,
          'DELETE',
        )
        expect(await revoked.json()).toEqual({ existed: true })
        const operator = (
          await (
            await send(
              control.operatorUrl,
              '/operator/v1/audit?limit=100',
              operatorToken,
            )
          ).json()
        ).events
        expect(operator).toContainEqual(
          expect.objectContaining({
            actor: 'operator',
            project: project.id,
            targetKeyId: project.key.id,
            method: 'POST',
            route: '/operator/v1/projects',
            status: 201,
          }),
        )
        expect(operator).toContainEqual(
          expect.objectContaining({
            targetKeyId: extraKey,
            project: project.id,
            method: 'DELETE',
            status: 200,
          }),
        )
        const page = (
          await (
            await send(
              control.apiUrl,
              `/v1/audit?before=${create.id}&limit=1`,
              project.key.key,
            )
          ).json()
        ).events
        expect(page).toHaveLength(1)
        expect(BigInt(page[0].id)).toBeLessThan(BigInt(create.id))
        const other = await (
          await send(control.apiUrl, `/v1/audit?project=${project.id}`, apiKey)
        ).text()
        expect(other).not.toContain(project.key.id)
        await control.sandboxes.db.execute(
          sql`UPDATE audit_events SET at=now()-interval '3 days' WHERE key_id=${project.key.id}`,
        )
        await control.sandboxes.db.execute(
          sql`UPDATE audit_events SET at=now()-interval '1 day' WHERE target_key_id=${extraKey}`,
        )
        await control.runtime.upkeep()
        const retained = await control.sandboxes.db.execute(
          sql`SELECT count(*)::int AS records FROM audit_events WHERE at<now()-interval '2 days'`,
        )
        expect(retained.rows[0]?.records).toBe(0)
        expect(
          (
            await control.sandboxes.db.execute(
              sql`SELECT id FROM audit_events WHERE target_key_id=${extraKey}`,
            )
          ).rows,
        ).toHaveLength(2)
      },
      undefined,
      '2',
    )
  },
)

test.skipIf(!hasDatabase)(
  'a rejected create has no audit sandbox before admission',
  async () => {
    await withControl(async (control) => {
      const headers = {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      }
      const rejected = await fetch(new URL('/v1/sandboxes', control.apiUrl), {
        method: 'POST',
        headers,
        body: JSON.stringify({ image: 'one', template: 'nextjs' }),
      })
      expect(rejected.status).toBe(422)
      const history = await (
        await fetch(new URL('/v1/audit', control.apiUrl), { headers })
      ).json()
      expect(
        history.events.find(
          (record: { route: string }) => record.route === '/v1/sandboxes',
        ),
      ).toMatchObject({ sandbox: null, status: 422 })
    })
  },
)

test.skipIf(!hasDatabase)(
  'audit admission gates mutations and completion preserves a committed response',
  async () => {
    await withControl(async (control) => {
      const db = control.sandboxes.db
      const create = (name: string) =>
        fetch(new URL('/operator/v1/projects', control.operatorUrl), {
          method: 'POST',
          headers: {
            authorization: `Bearer ${operatorToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ name, key: true }),
        })
      await db.execute(
        sql.raw(
          "CREATE FUNCTION reject_audit_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated audit outage'; END $$",
        ),
      )
      await db.execute(
        sql.raw(
          'CREATE TRIGGER no_admission BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION reject_audit_write()',
        ),
      )
      expect((await create('Before admission')).status).toBe(500)
      expect(
        (
          await db.execute(
            sql`SELECT id FROM projects WHERE name='Before admission'`,
          )
        ).rows,
      ).toHaveLength(0)
      await db.execute(sql.raw('DROP TRIGGER no_admission ON audit_events'))
      await db.execute(
        sql.raw(
          'CREATE TRIGGER no_completion BEFORE UPDATE ON audit_events FOR EACH ROW EXECUTE FUNCTION reject_audit_write()',
        ),
      )
      const result = await create('After admission')
      expect(
        (
          await db.execute(
            sql`SELECT id FROM projects WHERE name='After admission'`,
          )
        ).rows,
      ).toHaveLength(1)
      expect(
        (
          await db.execute(
            sql`SELECT status FROM audit_events WHERE route='/operator/v1/projects'`,
          )
        ).rows,
      ).toEqual([{ status: null }])
      expect(result.status).toBe(201)
      expect((await result.json()).key.key).toBeString()
    })
  },
)
