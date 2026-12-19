// Unit tests for the Pi release phases' logic: node --test scripts/
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseArgs, addressOf, parseCheck, nodeAtLeast, floorFrom, toolchain, appsDown,
  compareCounts, schemaChanges, verifyVerdict, main, Stop, PHASES,
} from './pi-release.mjs'

const LIVE = 'a'.repeat(40)
const RELEASE = 'b'.repeat(40)
const allOnline = commit => ({
  commit,
  'pm2.home-fairy': 'online', 'pm2.kasa-sidecar': 'online', 'pm2.sonos-http-api': 'online',
})

test('verifyVerdict: a release passes only on its own commit, every app online and serving', () => {
  const ok = verifyVerdict({ checkRun: false, check: allOnline(RELEASE), to: RELEASE, page: '200', api: '401' })
  assert.deepEqual(ok, { ok: true, misses: [] })

  const stale = verifyVerdict({ checkRun: false, check: allOnline(LIVE), to: RELEASE, page: '200', api: '401' })
  assert.equal(stale.ok, false)
  assert.deepEqual(stale.misses, ['the Pi is on aaaaaaa, not bbbbbbb'])

  const down = { ...allOnline(RELEASE), 'pm2.kasa-sidecar': 'errored' }
  const v = verifyVerdict({ checkRun: false, check: down, to: RELEASE, page: '200', api: '500' })
  assert.equal(v.ok, false)
  assert.deepEqual(v.misses, [
    'not online: kasa-sidecar (errored)',
    'the app answered / with 200 and the API with 500',
  ])
})

test('verifyVerdict: a check run sees what is live, needs only the first page, and reports the rest', () => {
  // Release 5: a check run, the Pi still on what is live, serving. It must pass.
  const live = verifyVerdict({ checkRun: true, check: allOnline(LIVE), to: RELEASE, page: '200', api: '401' })
  assert.equal(live.ok, true)
  assert.deepEqual(live.misses, ['the Pi is on aaaaaaa, not bbbbbbb'])

  const sonosDown = { ...allOnline(LIVE), 'pm2.sonos-http-api': 'stopped' }
  const partly = verifyVerdict({ checkRun: true, check: sonosDown, to: RELEASE, page: '200', api: '0' })
  assert.equal(partly.ok, true)
  assert.equal(partly.misses.length, 3)

  // The Pi's probe prints 0 for a port nothing answers on…
  const dark = verifyVerdict({ checkRun: true, check: allOnline(LIVE), to: RELEASE, page: '0', api: '0' })
  assert.equal(dark.ok, false)
  assert.match(dark.misses.at(-1), /answered \/ with 0 and the API with 0/)
  // …and output that could not be read at all leaves both unset.
  const unread = verifyVerdict({ checkRun: true, check: allOnline(LIVE), to: RELEASE, page: undefined, api: undefined })
  assert.equal(unread.ok, false)
  assert.match(unread.misses.at(-1), /answered \/ with nothing and the API with nothing/)
})

test('parseArgs takes a target and a phase from the fixed list', () => {
  assert.deepEqual(parseArgs(['--target', '192.168.10.201', '--phase', 'deploy']),
    { target: '192.168.10.201', phase: 'deploy' })
  assert.deepEqual(PHASES, ['preflight', 'rollback_point', 'promote', 'snapshot', 'rehearse', 'deploy', 'verify'])
})

test('parseArgs refuses a missing target, an unknown phase and stray arguments', () => {
  assert.throws(() => parseArgs(['--phase', 'deploy']), /--target is required/)
  assert.throws(() => parseArgs(['--target', 'x', '--phase', 'secrets']), /Unknown phase secrets/)
  assert.throws(() => parseArgs(['--target', '--phase', 'deploy']), /--target needs a value/)
  assert.throws(() => parseArgs(['--target', 'x', '--phase', 'deploy', '--force']), /Unknown argument/)
})

test('addressOf takes the address from user@address', () => {
  assert.equal(addressOf('queen@192.168.10.201'), '192.168.10.201')
  assert.equal(addressOf('192.168.10.201'), '192.168.10.201')
})

test('parseCheck reads the name: value lines and ignores the rest', () => {
  const c = parseCheck([
    'host: pi',
    'node: v24.22.3',
    'tool.g++: g++ (Debian 12.2.0-14) 12.2.0',
    'pm2.home-fairy: online',
    'some ssh banner',
    'local_edits: 0',
  ].join('\n'))
  assert.equal(c.host, 'pi')
  assert.equal(c.node, 'v24.22.3')
  assert.equal(c['tool.g++'], 'g++ (Debian 12.2.0-14) 12.2.0')
  assert.equal(c['pm2.home-fairy'], 'online')
  assert.equal(c.local_edits, '0')
  assert.equal(Object.keys(c).length, 5)
})

test('nodeAtLeast compares major, minor and patch as numbers', () => {
  assert.equal(nodeAtLeast('v24.22.3', '24.22.3'), true)
  assert.equal(nodeAtLeast('v24.22.2', '24.22.3'), false)
  assert.equal(nodeAtLeast('v24.100.0', '24.22.3'), true)
  assert.equal(nodeAtLeast('v26.0.0', '24.22.3'), true)
  assert.equal(nodeAtLeast('v22.11.0', '>=24.22.3'), false)
  assert.equal(nodeAtLeast('none', '24.22.3'), false)
})

test('floorFrom reads engines.node, and stops when there is none', () => {
  assert.equal(floorFrom(JSON.stringify({ engines: { node: '>=24.22.3' } })), '24.22.3')
  assert.throws(() => floorFrom('{}'), Stop)
})

test('toolchain names what is missing for a native build', () => {
  assert.deepEqual(toolchain({ 'tool.make': 'GNU Make 4.3', 'tool.g++': 'g++ 12', 'tool.python3': 'Python 3.11.2' }),
    { complete: true, missing: [] })
  assert.deepEqual(toolchain({ 'tool.make': 'none', 'tool.g++': 'none', 'tool.python3': 'Python 3.11.2' }),
    { complete: false, missing: ['make', 'g++'] })
})

test('appsDown lists every PM2 app that is not online', () => {
  assert.deepEqual(appsDown({ 'pm2.home-fairy': 'online', 'pm2.kasa-sidecar': 'errored' }),
    ['kasa-sidecar', 'sonos-http-api'])
})

test('compareCounts: a table gone or emptied is lost; trimmed rows are only reported', () => {
  const r = compareCounts(
    { rooms: 5, logs: 1000, scenes: 3, device_history: 10 },
    { rooms: 5, logs: 400, scenes: 0, notifications: 2, device_history: 12 })
  assert.deepEqual(r.lost, ['scenes is empty (had 3 rows)'])
  assert.deepEqual(r.fell, ['logs 1000 -> 400'])
  assert.deepEqual(r.grew, ['device_history 10 -> 12'])
  assert.deepEqual(r.added, ['notifications'])
  assert.deepEqual(compareCounts({ rooms: 2 }, {}).lost, ['rooms is gone (had 2 rows)'])
  assert.deepEqual(compareCounts({ empty: 0 }, { empty: 0 }).lost, [])
})

test('schemaChanges names new tables, new columns and removals', () => {
  assert.deepEqual(
    schemaChanges({ rooms: ['id', 'name'], old: ['id'] }, { rooms: ['id', 'name', 'icon'], fresh: ['id'] }),
    ['rooms: new column icon', 'new table fresh', 'table old removed'])
  assert.deepEqual(schemaChanges({ a: ['x'] }, { a: ['x'] }), [])
})

test('main stops with a plain message, and exit 1, when no release commit is given', async () => {
  const saved = process.env.FAIRY_RELEASE_TO_SHA
  delete process.env.FAIRY_RELEASE_TO_SHA
  const lines = []
  const write = process.stdout.write
  process.stdout.write = s => { lines.push(String(s)); return true }
  try {
    assert.equal(await main(['--target', '192.168.10.201', '--phase', 'preflight']), 1)
  } finally {
    process.stdout.write = write
    if (saved !== undefined) process.env.FAIRY_RELEASE_TO_SHA = saved
  }
  assert.match(lines.join(''), /STOPPED: FAIRY_RELEASE_TO_SHA is not set/)
})
