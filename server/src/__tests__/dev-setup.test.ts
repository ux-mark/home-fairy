/**
 * dev-setup: the sign-in tables, the dev admin, and which origins a dev
 * server trusts. Runs against a fresh database, as a new dev environment
 * does.
 */

import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-setup-test-'))
process.env.FAIRY_DB_PATH = path.join(tmpDir, 'test.sqlite')

// Imports must come AFTER FAIRY_DB_PATH is set.
const { initDb, db } = await import('../db/index.js')
const { auth } = await import('../lib/auth.js')
const {
  ensureAuthTables, ensureDevAdmin, devAdminFromEnv, sameOriginOf, DEV_ADMIN_DEFAULTS,
} = await import('../lib/dev-setup.js')

function tables(): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
    .map((r) => r.name)
}

before(() => {
  initDb()
})

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('sign-in tables and the dev admin, on a fresh database', () => {
  test('ensureAuthTables creates the Better Auth tables, and a second run makes nothing', async () => {
    assert.ok(!tables().includes('user'))
    const made = await ensureAuthTables(auth.options)
    for (const t of ['user', 'session', 'account', 'verification']) {
      assert.ok(made.includes(t), `made ${t}`)
      assert.ok(tables().includes(t), `${t} exists`)
    }
    assert.deepEqual(await ensureAuthTables(auth.options), [])
  })

  test('with no users, ensureDevAdmin makes an admin who can sign in', async () => {
    const email = await ensureDevAdmin(db, auth)
    assert.equal(email, DEV_ADMIN_DEFAULTS.email)

    const row = db.prepare('SELECT role FROM "user" WHERE email = ?').get(email) as { role: string }
    assert.equal(row.role, 'admin')

    const res = await auth.api.signInEmail({
      body: { email: DEV_ADMIN_DEFAULTS.email, password: DEV_ADMIN_DEFAULTS.password },
    })
    assert.equal(res.user.email, DEV_ADMIN_DEFAULTS.email)
  })

  test('once anyone exists, ensureDevAdmin makes nobody', async () => {
    const before = (db.prepare('SELECT COUNT(*) AS n FROM "user"').get() as { n: number }).n
    assert.equal(await ensureDevAdmin(db, auth, { email: 'second@home-fairy.test', password: 'another-password', name: 'X' }), null)
    const after = (db.prepare('SELECT COUNT(*) AS n FROM "user"').get() as { n: number }).n
    assert.equal(after, before)
  })
})

describe('devAdminFromEnv', () => {
  test('defaults when server/.env sets nothing', () => {
    assert.deepEqual(devAdminFromEnv({}), { ...DEV_ADMIN_DEFAULTS })
  })

  test('DEV_ADMIN_* override the defaults', () => {
    assert.deepEqual(
      devAdminFromEnv({ DEV_ADMIN_EMAIL: ' me@example.ie ', DEV_ADMIN_PASSWORD: 'p4ssword!', DEV_ADMIN_NAME: 'Me' }),
      { email: 'me@example.ie', password: 'p4ssword!', name: 'Me' },
    )
  })
})

describe('sameOriginOf', () => {
  const h = (init: Record<string, string>) => new Headers(init)

  test('trusts the page its own address, as the preview proxy forwards it', () => {
    assert.equal(
      sameOriginOf(h({ origin: 'https://pro.fairy:5204', host: 'pro.fairy:5204' })),
      'https://pro.fairy:5204',
    )
    assert.equal(
      sameOriginOf(h({ origin: 'https://pro.fairy:5204', host: 'localhost:3004', 'x-forwarded-host': 'pro.fairy:5204' })),
      'https://pro.fairy:5204',
    )
  })

  test('refuses another site, a different port, and no or a broken Origin', () => {
    assert.equal(sameOriginOf(h({ origin: 'https://evil.example', host: 'pro.fairy:5204' })), null)
    assert.equal(sameOriginOf(h({ origin: 'https://pro.fairy:5205', host: 'pro.fairy:5204' })), null)
    assert.equal(sameOriginOf(h({ host: 'pro.fairy:5204' })), null)
    assert.equal(sameOriginOf(h({ origin: 'null', host: 'pro.fairy:5204' })), null)
  })
})
