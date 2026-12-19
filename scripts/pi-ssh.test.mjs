// Unit tests for the Pi helper's file copies: node --test scripts/
//
// No Pi is involved. A stand-in `ssh` on PATH runs the remote command in a
// temporary "home" and, like the real Pi's login shell, prints
// "Agent pid …" before anything else (what stopped release 7's snapshot).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'

const HELPER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pi-ssh.sh')

function world() {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-ssh-test-'))
  const home = path.join(root, 'home')
  const here = path.join(root, 'here')
  const bin = path.join(root, 'bin')
  for (const d of [home, here, bin]) mkdirSync(d)
  // The last argument is the remote command; everything before it is options
  // and the target. FAKE_CORRUPT adds a byte to what `cat` sends.
  writeFileSync(path.join(bin, 'ssh'), `#!/bin/bash
cmd="\${@: -1}"
printf '%s\\n' "$cmd" >> "$FAKE_LOG"
cd "$FAKE_HOME" || exit 255
echo "Agent pid 3851507"
if [ "\${FAKE_CORRUPT:-}" = 1 ]; then cmd="\${cmd/exec cat/cat}; printf x"; fi
exec bash -c "$cmd"
`)
  chmodSync(path.join(bin, 'ssh'), 0o755)
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_HOME: home,
    FAKE_LOG: path.join(root, 'remote-commands.log'),
    FAIRY_SSH_KEY: 'not a real key',
    FAIRY_SSH_TARGET: 'tester@pi.invalid',
    FAIRY_SSH_KNOWN_HOSTS: 'pi.invalid ssh-ed25519 AAAA',
  }
  const helper = (args, extra = {}) =>
    spawnSync('bash', [HELPER, ...args], { env: { ...env, ...extra }, encoding: 'utf8' })
  const sent = () => readFileSync(path.join(root, 'remote-commands.log'), 'utf8').trim().split('\n')
  return { home, here, helper, sent }
}

// The Pi's login shell is fish. A remote command it reads exactly as bash
// would: bash -c with a single-quoted script (no quote or backslash inside)
// and plain paths.
const FISH_SAFE = /^bash -c '[^'\\]*' pi-ssh( [A-Za-z0-9._\/+-]+)*$/

// Bytes that would trip a text-minded copy: NULs, newlines, a fake marker.
const awkward = () => Buffer.concat([
  Buffer.from('Agent pid 1\nPI-SSH-BEGIN-0000\n\0\0SQLite format 3\0'),
  randomBytes(200_000),
  Buffer.from('\n'),
])

test('get copies a file byte for byte past the login shell\'s "Agent pid" line', () => {
  const { home, here, helper } = world()
  const data = awkward()
  mkdirSync(path.join(home, 'backups'))
  writeFileSync(path.join(home, 'backups', 'snap.sqlite'), data)
  const local = path.join(here, 'snap.sqlite')
  const r = helper(['get', 'backups/snap.sqlite', local])
  assert.equal(r.status, 0, r.stderr)
  assert.ok(readFileSync(local).equals(data))
  assert.deepEqual(readdirSync(here), ['snap.sqlite'], 'no temporary files left behind')
})

test('every remote command get and put send reads the same to fish as to bash', () => {
  const { home, here, helper, sent } = world()
  writeFileSync(path.join(home, 'a.sqlite'), awkward())
  assert.equal(helper(['get', 'a.sqlite', path.join(here, 'a.sqlite')]).status, 0)
  assert.equal(helper(['put', path.join(here, 'a.sqlite'), 'b.sqlite']).status, 0)
  const commands = sent()
  assert.ok(commands.length >= 5)
  for (const c of commands) assert.match(c, FISH_SAFE)
})

test('a path with a space or a quote is refused before anything is sent', () => {
  const { here, helper } = world()
  for (const bad of ['my backups/x.sqlite', "it's.sqlite"]) {
    const r = helper(['get', bad, path.join(here, 'x.sqlite')])
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /won't send to the Pi/)
  }
  assert.deepEqual(readdirSync(here), [])
})

test('get of a missing file fails and keeps nothing', () => {
  const { here, helper } = world()
  const local = path.join(here, 'none.sqlite')
  const r = helper(['get', 'backups/none.sqlite', local])
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /couldn't read backups\/none\.sqlite/)
  assert.deepEqual(readdirSync(here), [])
})

test('get refuses a copy whose sha256 does not match the Pi\'s, and keeps nothing', () => {
  const { home, here, helper } = world()
  writeFileSync(path.join(home, 'snap.sqlite'), awkward())
  const local = path.join(here, 'snap.sqlite')
  const r = helper(['get', 'snap.sqlite', local], { FAKE_CORRUPT: '1' })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /doesn't match the Pi's/)
  assert.ok(!existsSync(local))
  assert.deepEqual(readdirSync(here), [])
})

test('put copies a file byte for byte and leaves no temporary file on the Pi', () => {
  const { home, here, helper } = world()
  const data = awkward()
  mkdirSync(path.join(home, 'data'))
  const local = path.join(here, 'db.sqlite')
  writeFileSync(local, data)
  const r = helper(['put', local, 'data/thefairies.sqlite'])
  assert.equal(r.status, 0, r.stderr)
  assert.ok(readFileSync(path.join(home, 'data', 'thefairies.sqlite')).equals(data))
  assert.deepEqual(readdirSync(path.join(home, 'data')), ['thefairies.sqlite'])
})

test('put of a missing local file fails before reaching the Pi', () => {
  const { home, helper } = world()
  const r = helper(['put', '/nonexistent/db.sqlite', 'db.sqlite'])
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /no file \/nonexistent\/db\.sqlite here/)
  assert.deepEqual(readdirSync(home), [])
})
