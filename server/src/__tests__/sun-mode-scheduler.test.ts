/**
 * Sun-mode scheduler with and without a location.
 *
 * With no Latitude/Longitude the scheduler used to throw from init(), inside
 * the server's listen callback, which took the whole server down. Now it
 * pauses, says so once, and starts as soon as Settings saves a location.
 */

import { test, describe, before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import express from 'express'
import http from 'node:http'
import { AddressInfo } from 'node:net'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sun-mode-scheduler-test-'))
process.env.FAIRY_DB_PATH = path.join(tmpDir, 'test.sqlite')

// Imports must come AFTER FAIRY_DB_PATH is set.
const { initDb, db } = await import('../db/index.js')
const store = await import('../lib/settings-store.js')
const { sunModeScheduler } = await import('../lib/sun-mode-scheduler.js')
const { default: settingsRouter } = await import('../routes/settings.js')

const app = express()
app.use(express.json())
app.use('/api/settings', settingsRouter)

let server: http.Server
let baseUrl: string

function put(pathname: string, body: unknown): Promise<number> {
  const url = new URL(pathname, baseUrl)
  const payload = JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        method: 'PUT',
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
      },
      (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode ?? 0))
      },
    )
    req.on('error', reject)
    req.end(payload)
  })
}

function pausedLogCount(): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM logs WHERE message LIKE 'Sun modes paused%'").get() as { n: number }
  return row.n
}

function hasMidnightTimer(): boolean {
  return (sunModeScheduler as unknown as { midnightTimer: unknown }).midnightTimer != null
}

const noLocation = { latitude: null, longitude: null, timezone: 'Europe/Dublin', locale: 'en-IE' }
const dublin = { latitude: 53.34, longitude: -6.27, timezone: 'Europe/Dublin', locale: 'en-IE' }

before(async () => {
  initDb()
  server = app.listen(0)
  await new Promise<void>((resolve) => server.once('listening', () => resolve()))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

beforeEach(() => {
  sunModeScheduler.shutdown()
  db.prepare('DELETE FROM app_settings').run()
  db.prepare('DELETE FROM logs').run()
  store._resetForTests()
  store.hydrate()
})

after(async () => {
  sunModeScheduler.shutdown()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('sun-mode scheduler without a location', () => {
  test('init() does not throw; sun modes pause and say so once', () => {
    store.setLocation(noLocation)
    assert.doesNotThrow(() => sunModeScheduler.init())
    assert.equal(sunModeScheduler.isActive(), false)
    assert.equal(pausedLogCount(), 1)

    // A later reschedule (midnight, a mode change) stays quiet.
    assert.doesNotThrow(() => sunModeScheduler.refreshFromDb())
    assert.equal(pausedLogCount(), 1)
  })

  test('the midnight refresh is still set, so a later location is picked up', () => {
    store.setLocation(noLocation)
    sunModeScheduler.init()
    assert.equal(hasMidnightTimer(), true)
  })
})

describe('saving a location in Settings', () => {
  test('starts sun modes straight away', async () => {
    store.setLocation(noLocation)
    sunModeScheduler.init()
    assert.equal(sunModeScheduler.isActive(), false)

    const status = await put('/api/settings/location', dublin)
    assert.equal(status, 200)
    assert.equal(sunModeScheduler.isActive(), true)
    assert.doesNotThrow(() => sunModeScheduler.getSchedule())
  })

  test('rescheduling the day keeps the midnight refresh', async () => {
    store.setLocation(dublin)
    sunModeScheduler.init()
    assert.equal(hasMidnightTimer(), true)

    assert.equal(await put('/api/settings/location', { ...dublin, latitude: 51.9 }), 200)
    assert.equal(hasMidnightTimer(), true)
  })
})
