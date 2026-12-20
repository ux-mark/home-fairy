/**
 * Fairy devices: the micro-devices Fairy Strip (GET /set) beside the older
 * DotStar board code (POST /command), chosen by attributes.boardCode.
 *
 * A fake board on 127.0.0.1 records every request, so these tests see exactly
 * what Home Fairy sends a strip.
 */
import { test, describe, before, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import express from 'express'
import { AddressInfo } from 'node:net'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fairy-devices-test-'))
process.env.FAIRY_DB_PATH = path.join(tmpDir, 'test.sqlite')

const { initDb, db, run, getOne } = await import('../db/index.js')
const { fairyDevices, findFairyDeviceById, normaliseAddress, hexToRgb, resetFollowing } = await import('../lib/fairy-devices.js')
const { subnetHosts, readArp, scanForStrips, useDiscoveryDeps } = await import('../lib/fairy-discovery.js')
const { stripQuery } = await import('../lib/fairy-strip-client.js')
const { default: hubitatRouter } = await import('../routes/hubitat.js')

interface Seen { method: string; url: string; body: string }

let board: http.Server
let boardAddress: string
let seen: Seen[] = []
let reply = { message: 'Colour on at 40% brightness', brightness: 40, limited: false }

let app: http.Server
let appUrl: string

function listen(server: http.Server): Promise<number> {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)))
}

async function call(method: string, pathname: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(new URL(pathname, appUrl), {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : {} }
}

function addFairy(id: number, label: string, attributes: Record<string, unknown>) {
  run(
    "INSERT INTO hub_devices (id, label, device_type, attributes) VALUES (?, ?, 'fairy', ?)",
    [id, label, JSON.stringify(attributes)],
  )
}

function attributesOf(id: number): Record<string, unknown> {
  return JSON.parse(getOne<{ attributes: string }>('SELECT attributes FROM hub_devices WHERE id = ?', [id])!.attributes)
}

before(async () => {
  initDb()
  board = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', body })
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(req.url?.startsWith('/set') ? reply : { ok: true }))
    })
  })
  boardAddress = `127.0.0.1:${await listen(board)}`

  const e = express()
  e.use(express.json())
  e.use('/api/hubitat', hubitatRouter)
  app = http.createServer(e)
  appUrl = `http://127.0.0.1:${await listen(app)}`
})

beforeEach(() => {
  seen = []
  reply = { message: 'Colour on at 40% brightness', brightness: 40, limited: false }
  run('DELETE FROM hub_devices')
  run('DELETE FROM device_rooms')
  run('DELETE FROM device_health')
  // No test ever scans a real network: by default nothing is found.
  useDiscoveryDeps({ staticHosts: () => [], scanHosts: () => [], readArp: async () => new Map(), lookup: async host => host, reverse: async () => null })
  resetFollowing()
})

after(() => {
  board.close()
  app.close()
  db.close()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('addresses and settings', () => {
  test('an address is a hostname or IP with an optional port, and nothing else', () => {
    assert.equal(normaliseAddress('work-strip.fairy'), 'work-strip.fairy')
    assert.equal(normaliseAddress(' Work-Strip.Fairy '), 'work-strip.fairy')
    assert.equal(normaliseAddress('http://192.168.10.50/'), '192.168.10.50')
    assert.equal(normaliseAddress('192.168.10.50:8080'), '192.168.10.50:8080')
    assert.equal(normaliseAddress(''), null)
    assert.equal(normaliseAddress('strip.fairy/set'), null)
    assert.equal(normaliseAddress('user@strip.fairy'), null)
    assert.equal(normaliseAddress('strip.fairy:99999'), null)
    assert.equal(normaliseAddress('-strip'), null)
  })

  test('colours are read from #rrggbb', () => {
    assert.deepEqual(hexToRgb('#ff8000'), { r: 255, g: 128, b: 0 })
    assert.equal(hexToRgb('orange'), null)
  })

  test('every number sent to the strip is held to the range the board takes', () => {
    assert.equal(stripQuery({ type: 'rgb', r: 300, g: -5, b: 12.6, bright: 140 }), 'type=rgb&r=255&g=0&b=13&bright=100')
    assert.equal(stripQuery({ type: 'rainbow', repeat: 40, bright: 50 }), 'type=rainbow&repeat=16&bright=50')
    assert.equal(stripQuery({ type: 'off' }), 'type=off')
  })
})

describe('the micro-devices strip', () => {
  test('on with a colour sends GET /set with rgb and brightness, and remembers it', async () => {
    addFairy(-1, 'Work strip', { IPAddress: boardAddress, boardCode: 'strip' })
    const dev = findFairyDeviceById(-1)!
    const result = await fairyDevices.turnOn(dev, { pattern: 'colour', colour: '#f08c0f', brightness: 40 })

    assert.equal(seen.length, 1)
    assert.equal(seen[0].method, 'GET')
    assert.equal(seen[0].url, '/set?type=rgb&r=240&g=140&b=15&bright=40')
    assert.equal(result.message, 'Colour on at 40% brightness')
    const attrs = attributesOf(-1)
    assert.equal(attrs.switch, 'on')
    assert.equal(attrs.level, 40)
    assert.deepEqual(attrs.lastSetting, { type: 'rgb', r: 240, g: 140, b: 15, bright: 40 })
  })

  test('rainbow sends its repeat; a power-limited reply is passed on, not treated as a failure', async () => {
    addFairy(-1, 'Work strip', { IPAddress: boardAddress, boardCode: 'strip' })
    reply = { message: 'Rainbow on at 62% brightness, the most the power supply allows for it', brightness: 62, limited: true }
    const result = await fairyDevices.turnOn(findFairyDeviceById(-1)!, { pattern: 'rainbow', repeat: 2, brightness: 100 })

    assert.equal(seen[0].url, '/set?type=rainbow&repeat=2&bright=100')
    assert.equal(result.limited, true)
    const health = getOne<{ consecutive_failures: number }>("SELECT consecutive_failures FROM device_health WHERE device_type = 'hub' AND device_id = '-1'")
    assert.ok(!health || health.consecutive_failures === 0)
  })

  test('brightness alone keeps what the strip last showed', async () => {
    addFairy(-1, 'Work strip', { IPAddress: boardAddress, boardCode: 'strip', lastSetting: { type: 'rainbow', repeat: 3, bright: 80 } })
    await fairyDevices.setLevel(findFairyDeviceById(-1)!, 25)
    assert.equal(seen[0].url, '/set?type=rainbow&repeat=3&bright=25')
  })

  test('on with nothing remembered shows the board’s Morning colour', async () => {
    addFairy(-1, 'Work strip', { IPAddress: boardAddress, boardCode: 'strip' })
    await fairyDevices.turnOn(findFairyDeviceById(-1)!, {})
    assert.equal(seen[0].url, '/set?type=rgb&r=255&g=255&b=230&bright=100')
  })

  test('off sends type=off', async () => {
    addFairy(-1, 'Work strip', { IPAddress: boardAddress, boardCode: 'strip' })
    await fairyDevices.turnOff(findFairyDeviceById(-1)!)
    assert.equal(seen[0].url, '/set?type=off')
    assert.equal(attributesOf(-1).switch, 'off')
  })

  test('the connectivity probe changes nothing on the board', async () => {
    addFairy(-1, 'Work strip', { IPAddress: boardAddress, boardCode: 'strip' })
    await fairyDevices.ping(findFairyDeviceById(-1)!)
    assert.equal(seen[0].url, '/set')
  })
})

describe('the older board code', () => {
  test('a device with no board code is the older code, driven exactly as before', async () => {
    addFairy(-2, 'Long strip', { IPAddress: boardAddress })
    const dev = findFairyDeviceById(-2)!
    assert.equal(dev.boardCode, 'command')

    await fairyDevices.turnOn(dev, { pattern: 'colour', colour: '#ff0000', brightness: 50 })
    await fairyDevices.turnOff(dev)

    assert.deepEqual(seen.map(s => [s.method, s.url, JSON.parse(s.body)]), [
      ['POST', '/command', { bright: 127 }], // Math.round(50 * 2.55), as scenes always sent it
      ['POST', '/command', { bright: 0 }],
    ])
  })
})

describe('POST /api/hubitat/devices/:id/command for a fairy device', () => {
  test('goes to the board, not to Hubitat', async () => {
    addFairy(-1, 'Work strip', { IPAddress: boardAddress, boardCode: 'strip', level: 60, lastSetting: { type: 'rgb', r: 1, g: 2, b: 3, bright: 60 } })
    const on = await call('POST', '/api/hubitat/devices/-1/command', { command: 'on' })
    assert.equal(on.status, 200)
    const level = await call('POST', '/api/hubitat/devices/-1/command', { command: 'setLevel', value: 30 })
    assert.equal(level.status, 200)
    const off = await call('POST', '/api/hubitat/devices/-1/command', { command: 'off' })
    assert.equal(off.status, 200)
    assert.deepEqual(seen.map(s => s.url), [
      '/set?type=rgb&r=1&g=2&b=3&bright=60',
      '/set?type=rgb&r=1&g=2&b=3&bright=30',
      '/set?type=off',
    ])
  })

  test('refuses a command a fairy device has no meaning for', async () => {
    addFairy(-1, 'Work strip', { IPAddress: boardAddress, boardCode: 'strip' })
    const res = await call('POST', '/api/hubitat/devices/-1/command', { command: 'lock' })
    assert.equal(res.status, 400)
    assert.equal(seen.length, 0)
  })

  test('a board that does not answer is one failure, not two', async () => {
    addFairy(-1, 'Work strip', { IPAddress: '127.0.0.1:1', boardCode: 'strip' })
    const res = await call('POST', '/api/hubitat/devices/-1/command', { command: 'off' })
    assert.equal(res.status, 502)
    const health = getOne<{ consecutive_failures: number }>("SELECT consecutive_failures FROM device_health WHERE device_type = 'hub' AND device_id = '-1'")
    assert.equal(health?.consecutive_failures, 1)
  })
})

test('a fairy device can be assigned to a room', async () => {
  run("INSERT OR IGNORE INTO rooms (name) VALUES ('Office')")
  addFairy(-1, 'Work strip', { IPAddress: boardAddress, boardCode: 'strip' })
  const res = await call('POST', '/api/hubitat/device-rooms', { device_id: '-1', device_label: 'Work strip', device_type: 'fairy', room_name: 'Office' })
  assert.equal(res.status, 201)
})

describe('adding and editing strips', () => {
  test('find tells a micro-devices strip from the older code, and from nothing at all', async () => {
    const strip = await call('POST', '/api/hubitat/fairy-devices/find', { address: boardAddress })
    assert.deepEqual(strip.body, { address: boardAddress, found: true, boardCode: 'strip', existing: null })

    const older = http.createServer((_req, res) => { res.statusCode = 404; res.end('Not found') })
    const olderAddress = `127.0.0.1:${await listen(older)}`
    try {
      const res = await call('POST', '/api/hubitat/fairy-devices/find', { address: olderAddress })
      assert.equal(res.body.boardCode, 'command')
    } finally {
      older.close()
    }

    const none = await call('POST', '/api/hubitat/fairy-devices/find', { address: '127.0.0.1:1' })
    assert.deepEqual(none.body, { address: '127.0.0.1:1', found: false, boardCode: null, existing: null })
  })

  test('find names a strip already in Home Fairy at that address', async () => {
    addFairy(-1, 'Work strip', { IPAddress: boardAddress, boardCode: 'strip' })
    const res = await call('POST', '/api/hubitat/fairy-devices/find', { address: boardAddress })
    assert.deepEqual(res.body.existing, { id: -1, label: 'Work strip' })
  })

  test('find refuses an address the server could not use, with the reason under the field', async () => {
    const res = await call('POST', '/api/hubitat/fairy-devices/find', { address: 'http://strip.fairy/set?x' })
    assert.equal(res.status, 400)
    assert.match(String((res.body.fields as Record<string, string>).address), /work-strip\.fairy/)
  })

  test('wave hello lights a rainbow on the strip', async () => {
    const res = await call('POST', '/api/hubitat/fairy-devices/wave', { address: boardAddress, boardCode: 'strip' })
    assert.equal(res.status, 200)
    assert.equal(seen[0].url, '/set?type=rainbow&repeat=1&bright=40')
  })

  test('add makes a fairy device with a negative id, its board code, and its room', async () => {
    run("INSERT OR IGNORE INTO rooms (name) VALUES ('Office')")
    run("INSERT INTO hub_devices (id, label, device_type) VALUES (-3, 'Long strip', 'fairy')")
    const res = await call('POST', '/api/hubitat/fairy-devices', {
      label: ' Work strip ', address: 'Work-Strip.fairy', boardCode: 'strip', room_name: 'Office',
    })
    assert.equal(res.status, 201)
    assert.equal(res.body.id, -4)
    const dev = findFairyDeviceById(-4)!
    assert.equal(dev.label, 'Work strip')
    assert.equal(dev.address, 'work-strip.fairy')
    assert.equal(dev.boardCode, 'strip')
    const room = getOne<{ room_name: string; device_type: string }>("SELECT room_name, device_type FROM device_rooms WHERE device_id = '-4'")
    assert.deepEqual({ ...room }, { room_name: 'Office', device_type: 'fairy' })
  })

  test('add refuses a name or address already in use, saying which', async () => {
    addFairy(-1, 'Work strip', { IPAddress: 'work-strip.fairy', boardCode: 'strip' })
    const res = await call('POST', '/api/hubitat/fairy-devices', { label: 'work STRIP', address: 'work-strip.fairy', boardCode: 'strip' })
    assert.equal(res.status, 409)
    const fields = res.body.fields as Record<string, string>
    assert.equal(fields.label, "There's already a device called Work strip. Pick another name.")
    assert.match(fields.address, /Work strip already uses work-strip\.fairy/)
  })

  test('add puts each missing field’s reason under that field', async () => {
    const res = await call('POST', '/api/hubitat/fairy-devices', { label: '', address: '', boardCode: 'neopixel' })
    assert.equal(res.status, 400)
    assert.deepEqual(Object.keys(res.body.fields as object).sort(), ['address', 'boardCode', 'label'])
  })

  test('edit changes the board code and address, and a new name reaches rooms and scenes', async () => {
    run("INSERT OR IGNORE INTO rooms (name) VALUES ('Office')")
    addFairy(-1, 'Long strip', { IPAddress: '192.168.10.60', level: 70 })
    run("INSERT INTO device_rooms (device_id, device_label, device_type, room_name) VALUES ('-1', 'Long strip', 'fairy', 'Office')")
    run(
      "INSERT INTO scenes (name, commands) VALUES ('Evening', ?)",
      [JSON.stringify([{ type: 'fairy_device', name: 'Long strip', command: 'on', brightness: 70 }, { type: 'twinkly', name: 'Long strip', command: 'on' }])],
    )

    const res = await call('PATCH', '/api/hubitat/fairy-devices/-1', { label: 'Hall strip', address: 'hall-strip.fairy', boardCode: 'strip' })
    assert.equal(res.status, 200)

    const dev = findFairyDeviceById(-1)!
    assert.deepEqual([dev.label, dev.address, dev.boardCode, dev.attributes.level], ['Hall strip', 'hall-strip.fairy', 'strip', 70])
    assert.equal(getOne<{ device_label: string }>("SELECT device_label FROM device_rooms WHERE device_id = '-1'")?.device_label, 'Hall strip')
    const commands = JSON.parse(getOne<{ commands: string }>("SELECT commands FROM scenes WHERE name = 'Evening'")!.commands)
    assert.equal(commands[0].name, 'Hall strip')
    assert.equal(commands[1].name, 'Long strip', 'only fairy_device commands follow the rename')
    run("DELETE FROM scenes WHERE name = 'Evening'")
  })

  test('edit refuses a device that is not a fairy device', async () => {
    run("INSERT INTO hub_devices (id, label, device_type) VALUES (42, 'Lamp', 'switch')")
    const res = await call('PATCH', '/api/hubitat/fairy-devices/42', { boardCode: 'strip' })
    assert.equal(res.status, 404)
  })
})

describe('finding strips on the network', () => {
  test('the scan covers every other address on each of the Pi’s private networks', () => {
    const hosts = subnetHosts({
      wlan0: [{ address: '192.168.50.2', family: 'IPv4', internal: false } as never],
      lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true } as never],
      tun0: [{ address: '100.64.0.7', family: 'IPv4', internal: false } as never],
    })
    assert.equal(hosts.length, 253)
    assert.ok(hosts.includes('192.168.50.101'))
    assert.ok(!hosts.includes('192.168.50.2'), 'not the Pi itself')
    assert.ok(!hosts.some(h => h.startsWith('100.64.')), 'not a public or carrier network')
  })

  test('MACs come from the neighbour table, leaving out incomplete entries', async () => {
    const file = path.join(tmpDir, 'arp')
    fs.writeFileSync(file, [
      'IP address       HW type     Flags       HW address            Mask     Device',
      '192.168.50.101   0x1         0x2         28:CD:C1:0A:BB:01     *        wlan0',
      '192.168.50.102   0x1         0x0         00:00:00:00:00:00     *        wlan0',
    ].join('\n'))
    assert.deepEqual([...(await readArp(file))], [['192.168.50.101', '28:cd:c1:0a:bb:01']])
  })

  test('a strip found by IP is named by reverse DNS and known by its MAC', async () => {
    const found = await scanForStrips({
      staticHosts: () => ['10.0.0.9:8080'],
      scanHosts: () => ['10.0.0.5', '10.0.0.6', '10.0.0.7'],
      isStrip: async address => ['10.0.0.6', '10.0.0.9:8080'].includes(address),
      reverse: async ip => (ip === '10.0.0.6' ? 'work-strip.fairy' : null),
      lookup: async host => host,
      readArp: async () => new Map([['10.0.0.6', 'aa:bb:cc:00:00:06']]),
    })
    assert.deepEqual(found, [
      { address: '10.0.0.9:8080', ip: '10.0.0.9', hostname: null, mac: null },
      { address: 'work-strip.fairy', ip: '10.0.0.6', hostname: 'work-strip.fairy', mac: 'aa:bb:cc:00:00:06' },
    ])
  })

  test('discover lists what answered and says which are already added', async () => {
    addFairy(-1, 'Work strip', { IPAddress: 'old-name.fairy', boardCode: 'strip', mac: 'aa:bb:cc:00:00:06' })
    useDiscoveryDeps({
      staticHosts: () => [],
      scanHosts: () => ['10.0.0.6', '10.0.0.7'],
      isStrip: async () => true,
      reverse: async () => null,
      lookup: async host => host,
      readArp: async () => new Map([['10.0.0.6', 'aa:bb:cc:00:00:06']]),
    })
    const res = await call('GET', '/api/hubitat/fairy-devices/discover')
    assert.equal(res.status, 200)
    assert.deepEqual(res.body.strips, [
      { address: '10.0.0.6', ip: '10.0.0.6', hostname: null, mac: 'aa:bb:cc:00:00:06', existing: { id: -1, label: 'Work strip' } },
      { address: '10.0.0.7', ip: '10.0.0.7', hostname: null, mac: null, existing: null },
    ])
  })

  test('a strip saved by IP is recognised when found under its network name', async () => {
    addFairy(-1, 'Work strip', { IPAddress: '10.0.0.6', boardCode: 'strip' })
    useDiscoveryDeps({
      staticHosts: () => [],
      scanHosts: () => ['10.0.0.6'],
      isStrip: async () => true,
      reverse: async () => 'work-strip.fairy',
      lookup: async host => (host === 'work-strip.fairy' ? '10.0.0.6' : host),
      readArp: async () => new Map(),
    })
    const res = await call('GET', '/api/hubitat/fairy-devices/discover')
    const strips = res.body.strips as Array<{ address: string; existing: unknown }>
    assert.equal(strips[0].address, 'work-strip.fairy')
    assert.deepEqual(strips[0].existing, { id: -1, label: 'Work strip' })
  })
})

describe('following a strip whose address changed', () => {
  test('a strip that has answered is known by its MAC from then on', async () => {
    addFairy(-1, 'Work strip', { IPAddress: boardAddress, boardCode: 'strip' })
    useDiscoveryDeps({ readArp: async () => new Map([['127.0.0.1', 'aa:bb:cc:00:00:01']]) })
    await fairyDevices.turnOff(findFairyDeviceById(-1)!)
    assert.equal(attributesOf(-1).mac, 'aa:bb:cc:00:00:01')
  })

  test('when it stops answering, Home Fairy finds it by MAC, carries on there and remembers the new address', async () => {
    addFairy(-1, 'Work strip', { IPAddress: '127.0.0.1:1', boardCode: 'strip', mac: 'aa:bb:cc:00:00:01' })
    useDiscoveryDeps({
      staticHosts: () => [boardAddress],
      scanHosts: () => [],
      reverse: async () => null,
      readArp: async () => new Map([['127.0.0.1', 'aa:bb:cc:00:00:01']]),
    })
    const result = await fairyDevices.turnOn(findFairyDeviceById(-1)!, { pattern: 'colour', colour: '#ff0000', brightness: 50 })
    assert.equal(result.message, 'Colour on at 40% brightness')
    assert.deepEqual(seen.map(s => s.url), ['/set', '/set?type=rgb&r=255&g=0&b=0&bright=50'], 'a search, then the command at the new address')
    assert.equal(findFairyDeviceById(-1)!.address, boardAddress)
    const health = getOne<{ consecutive_failures: number }>("SELECT consecutive_failures FROM device_health WHERE device_type = 'hub' AND device_id = '-1'")
    assert.ok(!health || health.consecutive_failures === 0, 'a strip that was found is not a failure')
  })

  test('a different strip at the new address is never mistaken for it', async () => {
    addFairy(-1, 'Work strip', { IPAddress: '127.0.0.1:1', boardCode: 'strip', mac: 'aa:bb:cc:00:00:01' })
    useDiscoveryDeps({
      staticHosts: () => [boardAddress],
      scanHosts: () => [],
      reverse: async () => null,
      readArp: async () => new Map([['127.0.0.1', 'aa:bb:cc:00:00:99']]),
    })
    await assert.rejects(fairyDevices.turnOff(findFairyDeviceById(-1)!))
    assert.equal(findFairyDeviceById(-1)!.address, '127.0.0.1:1')
  })

  test('the network is searched at most once a minute for a strip that is simply off', async () => {
    addFairy(-1, 'Work strip', { IPAddress: '127.0.0.1:1', boardCode: 'strip', mac: 'aa:bb:cc:00:00:01' })
    let searches = 0
    useDiscoveryDeps({
      staticHosts: () => [],
      scanHosts: () => { searches++; return [] },
      readArp: async () => new Map(),
    })
    await assert.rejects(fairyDevices.turnOff(findFairyDeviceById(-1)!))
    await assert.rejects(fairyDevices.turnOff(findFairyDeviceById(-1)!))
    assert.equal(searches, 1)
  })

  test('changing a strip’s address forgets the old MAC', async () => {
    addFairy(-1, 'Work strip', { IPAddress: '10.0.0.6', boardCode: 'strip', mac: 'aa:bb:cc:00:00:06' })
    const res = await call('PATCH', '/api/hubitat/fairy-devices/-1', { address: 'hall-strip.fairy' })
    assert.equal(res.status, 200)
    assert.equal(attributesOf(-1).mac, undefined)
  })
})
