// Unit tests for the Pi release phases' logic: node --test scripts/
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  parseArgs, addressOf, parseCheck, nodeAtLeast, floorFrom, npmFloorFrom, toolchain, appsDown,
  compareCounts, schemaChanges, verifyVerdict, main, Stop, PHASES,
} from './pi-release.mjs'

const LIVE = 'a'.repeat(40)
const RELEASE = 'b'.repeat(40)
const allOnline = commit => ({
  commit,
  'pm2.home-fairy': 'online', 'pm2.kasa-sidecar': 'online',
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

  const kasaDown = { ...allOnline(LIVE), 'pm2.kasa-sidecar': 'stopped' }
  const partly = verifyVerdict({ checkRun: true, check: kasaDown, to: RELEASE, page: '200', api: '0' })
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

test('npmFloorFrom reads engines.npm, and is empty for a release that names none', () => {
  assert.equal(npmFloorFrom(JSON.stringify({ engines: { node: '>=24.22.3', npm: '>=11.19.0' } })), '11.19.0')
  assert.equal(npmFloorFrom(JSON.stringify({ engines: { node: '>=24.22.3' } })), '')
  assert.equal(npmFloorFrom('{}'), '')
})

test('the npm floor preflight holds the Pi to: 11.19.0 and later pass, older or missing npm stops', () => {
  const floor = npmFloorFrom(readFileSync(new URL('../server/package.json', import.meta.url), 'utf8'))
  assert.equal(floor, '11.19.0')
  for (const npm of ['11.19.0', '11.21.3', '12.2.3']) assert.equal(nodeAtLeast(npm, floor), true, npm)
  for (const npm of ['11.18.9', '10.9.2', 'none', '', undefined]) assert.equal(nodeAtLeast(npm, floor), false, String(npm))
})

test('toolchain names what is missing for a native build', () => {
  assert.deepEqual(toolchain({ 'tool.make': 'GNU Make 4.3', 'tool.g++': 'g++ 12', 'tool.python3': 'Python 3.11.2' }),
    { complete: true, missing: [] })
  assert.deepEqual(toolchain({ 'tool.make': 'none', 'tool.g++': 'none', 'tool.python3': 'Python 3.11.2' }),
    { complete: false, missing: ['make', 'g++'] })
})

test('appsDown lists every PM2 app that is not online', () => {
  assert.deepEqual(appsDown({ 'pm2.home-fairy': 'online', 'pm2.kasa-sidecar': 'errored' }), ['kasa-sidecar'])
  assert.deepEqual(appsDown({ 'pm2.kasa-sidecar': 'online' }), ['home-fairy'])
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

test('the Pi-side Python backup copies a live WAL database whole, and counts it as the Node counter does', async () => {
  const { spawnSync } = await import('node:child_process')
  const { mkdtempSync, existsSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = (await import('node:path')).default
  const { COUNT_JS, COUNT_PY, BACKUP_PY } = await import('./pi-release.mjs')
  const server = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'server')
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-backup-test-'))
  const live = path.join(dir, 'live.sqlite')
  const copy = path.join(dir, 'copy.sqlite')
  // A WAL database still open by its writer, with rows only in the WAL: what
  // the Pi's running app leaves for the snapshot to read.
  const writer = spawnSync('node', ['-e', `
    const Database = require('better-sqlite3')
    const db = new Database(process.argv[1])
    db.pragma('journal_mode = WAL')
    db.pragma('wal_autocheckpoint = 0')
    db.exec('CREATE TABLE rooms (id INTEGER PRIMARY KEY, name TEXT); CREATE TABLE "odd ""name""" (x)')
    const add = db.prepare('INSERT INTO rooms (name) VALUES (?)')
    for (let i = 0; i < 250; i++) add.run('room ' + i)
    db.exec('INSERT INTO "odd ""name""" VALUES (1), (2)')
    require('node:child_process').execFileSync('python3', ['-c', process.argv[2], process.argv[1], process.argv[3]], { stdio: 'inherit' })
    db.close()
  `, live, BACKUP_PY, copy], { cwd: server, encoding: 'utf8' })
  assert.equal(writer.status, 0, writer.stderr)
  assert.ok(existsSync(copy))
  const viaPy = JSON.parse(spawnSync('python3', ['-c', COUNT_PY, copy], { encoding: 'utf8' }).stdout)
  const viaJs = JSON.parse(spawnSync('node', ['-e', COUNT_JS, copy], { cwd: server, encoding: 'utf8' }).stdout)
  assert.deepEqual(viaPy, viaJs)
  assert.deepEqual(viaPy.counts, { 'odd "name"': 2, rooms: 250 })
  assert.deepEqual(viaPy.columns.rooms, ['id', 'name'])
  // One plain file: reading it left no -wal or -shm beside it.
  assert.ok(!existsSync(copy + '-wal') && !existsSync(copy + '-shm'))
})

test('the Python backup fails, and says so, when the database is missing', async () => {
  const { spawnSync } = await import('node:child_process')
  const { BACKUP_PY } = await import('./pi-release.mjs')
  const r = spawnSync('python3', ['-c', BACKUP_PY, '/nonexistent/db.sqlite', '/tmp/never-written.sqlite'], { encoding: 'utf8' })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /unable to open database/)
})
