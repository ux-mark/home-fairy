// Unit tests for deploy-to-pi.sh's guards: node --test scripts/
//
// No Pi is involved. The real deploy-to-pi.sh runs, through the real
// scripts/pi-ssh.sh, against a stand-in `ssh` that runs the remote script in a
// temporary "home" holding a stand-in checkout. npm, npx, pm2 and python3 are
// stand-ins too: each writes what it was asked to do to a log, so a test can
// see what the deploy reached and in what order. Node is the real one.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEPLOY = path.join(REPO, 'deploy-to-pi.sh')
const SERVER_PACKAGE = JSON.parse(readFileSync(path.join(REPO, 'server', 'package.json'), 'utf8'))

function script(file, body) {
  writeFileSync(file, `#!/bin/bash\n${body}`)
  chmodSync(file, 0o755)
}

// A driver that loads, or one whose native binary fails when a database is
// opened (as a real binary built for the wrong C library does).
const GOOD_DRIVER = `module.exports = class Database {
  prepare() { return { get: () => ({ v: '3.54.1' }) } }
  close() {}
}
`
const BROKEN_DRIVER = `module.exports = class Database {
  constructor() { throw new Error("/lib/aarch64-linux-gnu/libc.so.6: version 'GLIBC_2.38' not found") }
}
`

/**
 * A stand-in Pi. `npm` is the version `npm -v` reports; `driver` is what the
 * install leaves in server/node_modules/better-sqlite3 ('good' or 'broken');
 * `engines` replaces server/package.json's engines.
 */
function pi({ npm = '11.21.3', driver = 'good', engines = SERVER_PACKAGE.engines } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'deploy-to-pi-test-'))
  const home = path.join(root, 'home')
  const bin = path.join(root, 'bin')
  const checkout = path.join(home, 'home-fairy')
  const log = path.join(root, 'pi.log')
  for (const d of [bin, path.join(checkout, 'client'), path.join(checkout, 'server', 'kasa')]) {
    mkdirSync(d, { recursive: true })
  }
  writeFileSync(log, '')
  writeFileSync(path.join(checkout, 'server', 'package.json'),
    JSON.stringify({ ...SERVER_PACKAGE, engines }, null, 2))
  writeFileSync(path.join(checkout, 'server', 'kasa', 'requirements.txt'), '')
  writeFileSync(path.join(root, 'driver.js'), driver === 'good' ? GOOD_DRIVER : BROKEN_DRIVER)

  // The remote command is the last argument; the rest are options and the target.
  script(path.join(bin, 'ssh'), `cmd="\${@: -1}"
export HOME="$FAKE_HOME"
cd "$HOME" || exit 255
exec bash -c "$cmd"
`)
  script(path.join(bin, 'npm'), `case "$1" in
  -v) echo "$FAKE_NPM" ;;
  run) echo "npm $*" >> "$FAKE_LOG"
       mkdir -p server/node_modules/better-sqlite3
       cp "$FAKE_DRIVER" server/node_modules/better-sqlite3/index.js ;;
  *) echo "npm $*" >> "$FAKE_LOG" ;;
esac
`)
  script(path.join(bin, 'npx'), 'echo "npx $*" >> "$FAKE_LOG"\n')
  script(path.join(bin, 'pm2'), `echo "pm2 $*" >> "$FAKE_LOG"
case "$1" in
  jlist) echo '[{"name":"home-fairy","pm2_env":{"status":"online"}},{"name":"kasa-sidecar","pm2_env":{"status":"online"}}]' ;;
  describe) exit 1 ;;
  status) ;;
esac
`)
  script(path.join(bin, 'python3'), `echo "python3 $*" >> "$FAKE_LOG"
mkdir -p venv/bin && printf '#!/bin/bash\\n' > venv/bin/pip && chmod +x venv/bin/pip
`)
  script(path.join(bin, 'sleep'), '')
  script(path.join(bin, 'hostname'), 'echo 192.0.2.1\n')

  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_HOME: home,
    FAKE_LOG: log,
    FAKE_NPM: npm,
    FAKE_DRIVER: path.join(root, 'driver.js'),
    FAIRY_SSH_KEY: 'not a real key',
    FAIRY_SSH_TARGET: 'tester@pi.invalid',
    FAIRY_SSH_KNOWN_HOSTS: 'pi.invalid ssh-ed25519 AAAA',
  }
  const deploy = (args = []) => {
    const r = spawnSync('bash', [DEPLOY, ...args], { env, encoding: 'utf8' })
    return { ...r, said: r.stdout + r.stderr, steps: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) }
  }
  return { deploy }
}

test('server/package.json names the npm floor allowScripts needs, and allowScripts itself', () => {
  assert.equal(SERVER_PACKAGE.engines.npm, '>=11.19.0')
  assert.deepEqual(SERVER_PACKAGE.allowScripts, { 'better-sqlite3': false })
})

test('a deploy that passes both guards installs, checks the driver, builds, then reloads PM2', () => {
  const r = pi().deploy()
  assert.equal(r.status, 0, r.said)
  assert.match(r.said, /better-sqlite3 loads \(SQLite 3\.54\.1\)/)
  const at = step => r.steps.findIndex(s => s.startsWith(step))
  assert.ok(at('npm run install:all') >= 0, r.steps.join('\n'))
  assert.ok(at('npx vite build') > at('npm run install:all'))
  assert.ok(at('pm2 startOrReload') > at('npx tsc'))
  assert.match(r.said, /Deployment complete!/)
})

test('the npm guard stops before the install when the Pi\'s npm is older than 11.19', () => {
  for (const npm of ['11.18.9', '10.9.2', 'none']) {
    const r = pi({ npm }).deploy()
    assert.equal(r.status, 1, `npm ${npm}: ${r.said}`)
    assert.match(r.said, new RegExp(`the Pi runs npm ${npm.replace(/\./g, '\\.')}; home-fairy's server needs npm 11\\.19\\.0 or later`))
    assert.match(r.said, /Nothing was installed or restarted\./)
    assert.deepEqual(r.steps, [], `npm ${npm} reached: ${r.steps.join(', ')}`)
  }
})

test('the npm guard lets 11.19.0 and later through, npm 12 included', () => {
  for (const npm of ['11.19.0', '11.21.3', '12.2.3']) {
    const r = pi({ npm }).deploy()
    assert.equal(r.status, 0, `npm ${npm}: ${r.said}`)
    assert.ok(r.steps.includes('npm run install:all'))
  }
})

test('a checkout with no npm floor (from before allowScripts) is not held to one', () => {
  const r = pi({ npm: '10.9.2', engines: { node: SERVER_PACKAGE.engines.node } }).deploy()
  assert.equal(r.status, 0, r.said)
  assert.ok(r.steps.includes('npm run install:all'))
})

test('the driver guard stops after the install, before any build or PM2 reload, when better-sqlite3 does not load', () => {
  const r = pi({ driver: 'broken' }).deploy()
  assert.equal(r.status, 1, r.said)
  assert.match(r.said, /better-sqlite3 does not load on the Pi after the install/)
  assert.match(r.said, /GLIBC_2\.38/)
  assert.match(r.said, /Nothing was built or restarted: the running server carries on as it was\./)
  assert.match(r.said, /deploy-to-pi\.sh --ref/)
  assert.deepEqual(r.steps, ['npm run install:all'])
  assert.doesNotMatch(r.said, /Deployment complete!/)
})
