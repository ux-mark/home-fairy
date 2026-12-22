/**
 * Speakers that can't be reached: which set-up speakers no zone names, what
 * /api/sonos/mute-status reports with them, and the zone list emptied once
 * no speaker has answered two polls in a row. No Sonos hardware: the client
 * and registry are monkeypatched.
 */

import { test, describe, before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import express from 'express'
import http from 'node:http'
import net, { AddressInfo } from 'node:net'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonos-reach-test-'))
process.env.FAIRY_DB_PATH = path.join(tmpDir, 'test.sqlite')

const { initDb, db } = await import('../db/index.js')
const { sonosClient } = await import('../lib/sonos-client.js')
const { speakerRegistry } = await import('../lib/speaker-registry.js')
const { sonosManager, SonosManager, ZONES_FORGOTTEN_AFTER_FAILURES } = await import('../lib/sonos-manager.js')
const { unreachableSpeakers } = await import('../lib/sonos-reach.js')
const { portAnswers } = await import('../lib/speaker-registry.js')
const { default: sonosRouter } = await import('../routes/sonos.js')
type SonosZone = Awaited<ReturnType<typeof sonosClient.getZones>>[number]

function zone(coordinator: string, members: string[] = [coordinator], mute = false): SonosZone {
  return {
    coordinator: {
      roomName: coordinator,
      uuid: `RINCON_${coordinator.replace(/\W/g, '')}`,
      state: { mute, playbackState: 'PLAYING', currentTrack: {} } as SonosZone['coordinator']['state'],
    },
    members: members.map(name => ({ roomName: name, uuid: `RINCON_${name.replace(/\W/g, '')}` })),
  }
}

// What the fake network answers: zones, or null for "no speaker answered".
let network: SonosZone[] | null = []
let registryRefreshes = 0
sonosClient.getZones = async () => {
  if (network === null) throw new Error('No Sonos speaker answered on the network')
  return network
}
speakerRegistry.refresh = async () => { registryRefreshes++ }
// Discovery finds a speaker whenever the network has one.
speakerRegistry.list = () => network === null ? [] : [{ uuid: 'RINCON_Kitchen', ip: '127.0.0.1', room: 'Kitchen', model: 'Sonos', lastSeen: 0 }]

// Drive the private poll outcome the way the poll loop does.
type Internals = { applyZones(z: SonosZone[]): void; zonesUnreachable(): void; consecutiveFailures: number }
function internals(m: InstanceType<typeof SonosManager>): Internals {
  return m as unknown as Internals
}
async function poll(m: InstanceType<typeof SonosManager>): Promise<void> {
  try {
    internals(m).applyZones(await sonosClient.getZones())
    internals(m).consecutiveFailures = 0
  } catch {
    internals(m).zonesUnreachable()
  }
}

describe('unreachableSpeakers', () => {
  test('names the set-up speakers no zone has, in their order', () => {
    const zones = [zone('Kitchen')]
    assert.deepEqual(
      unreachableSpeakers(['Butler’s Kitchen', 'Kitchen', 'Living Room'], zones),
      ['Butler’s Kitchen', 'Living Room'],
    )
  })

  test('a grouped member counts as answering, and apostrophes and case do not matter', () => {
    const zones = [zone('Living Room', ['Living Room', "Butler's Kitchen"])]
    assert.deepEqual(unreachableSpeakers(['butler’s kitchen', 'Living Room'], zones), [])
  })

  test('with no zones at all, every set-up speaker is unreachable', () => {
    assert.deepEqual(unreachableSpeakers(['Kitchen', 'Loo'], []), ['Kitchen', 'Loo'])
  })
})

describe('portAnswers (the subnet sweep\'s quick knock)', () => {
  test('true where something listens, false where nothing does, within the time', async () => {
    const listener = net.createServer().listen(0, '127.0.0.1')
    await new Promise(r => listener.once('listening', r))
    const open = (listener.address() as AddressInfo).port
    assert.equal(await portAnswers('127.0.0.1', open, 700), true)
    listener.close()
    await new Promise(r => listener.once('close', r))
    const started = Date.now()
    assert.equal(await portAnswers('127.0.0.1', open, 700), false)
    assert.ok(Date.now() - started < 1000)
  })
})

describe('zones when speakers stop answering', () => {
  beforeEach(() => { network = []; registryRefreshes = 0 })

  test('one missed poll keeps the zones; the second empties them', async () => {
    const m = new SonosManager()
    network = [zone('Kitchen')]
    await poll(m)
    assert.equal(m.getZones().length, 1)

    network = null
    await poll(m)
    assert.equal(m.getZones().length, 1, 'a single blip keeps the last zones')
    for (let i = 1; i < ZONES_FORGOTTEN_AFTER_FAILURES; i++) await poll(m)
    assert.equal(m.getZones().length, 0)

    network = [zone('Kitchen')]
    await poll(m)
    assert.equal(m.getZones().length, 1, 'the speaker comes back on the next poll that answers')
  })

  test('Try again rediscovers, and says at once when nothing answers', async () => {
    const m = new SonosManager()
    network = [zone('Kitchen')]
    await poll(m)

    network = null
    assert.deepEqual(await m.refreshZonesNow(), [])
    assert.equal(registryRefreshes, 1)

    network = [zone('Kitchen'), zone('Loo')]
    assert.equal((await m.refreshZonesNow()).length, 2)
  })
})

describe('GET and POST /api/sonos/mute-status', () => {
  let server: http.Server
  let base = ''

  before(async () => {
    initDb()
    const app = express()
    app.use(express.json())
    app.use('/api/sonos', sonosRouter)
    await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()) })
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sonos`
  })

  after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  beforeEach(() => {
    db.prepare('DELETE FROM sonos_speakers').run()
    network = []
  })

  function setUp(...names: string[]): void {
    for (const name of names) {
      db.prepare('INSERT OR IGNORE INTO rooms (name) VALUES (?)').run(name)
      db.prepare('INSERT INTO sonos_speakers (room_name, speaker_name) VALUES (?, ?)').run(name, name)
    }
  }

  test('no Sonos set up: zero configured, nothing unreachable', async () => {
    const body = await (await fetch(`${base}/mute-status`)).json()
    assert.equal(body.configuredSpeakers, 0)
    assert.equal(body.totalSpeakers, 0)
    assert.deepEqual(body.unreachable, [])
  })

  test('set up but none answering: every speaker is named', async () => {
    setUp('Kitchen', 'Living Room')
    network = null
    const body = await (await fetch(`${base}/mute-status/refresh`, { method: 'POST' })).json()
    assert.equal(body.configuredSpeakers, 2)
    assert.equal(body.totalSpeakers, 0)
    assert.deepEqual(body.unreachable, ['Kitchen', 'Living Room'])
  })

  test('some answering: only the others are named, and mute counts what answers', async () => {
    setUp('Kitchen', 'Living Room', 'Loo')
    network = [zone('Kitchen', ['Kitchen'], true)]
    await sonosManager.refreshZonesNow()
    const body = await (await fetch(`${base}/mute-status`)).json()
    assert.equal(body.totalSpeakers, 1)
    assert.equal(body.allMuted, true)
    assert.deepEqual(body.unreachable, ['Living Room', 'Loo'])
  })
})
