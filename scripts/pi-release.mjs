#!/usr/bin/env node
// Code Fairy's Release phases for home-fairy on the Raspberry Pi.
//
//   node scripts/pi-release.mjs --target 192.168.10.201 --phase <name>
//
// .fairy-release.json names this script for every phase. Code Fairy runs them
// in order, from the main checkout, with FAIRY_RELEASE_TO_SHA (the commit being
// released), FAIRY_RELEASE_FROM_SHA (empty on a first release),
// FAIRY_RELEASE_LANE and FAIRY_RELEASE_MODE (`check` for a run that deploys
// nothing, whose verify looks at what is live now). The Pi is reached through
// scripts/pi-ssh.sh, with the key Docker Fairy makes for the run; nothing here
// holds a credential.
//
// The address is named on the command line so the production gate sees it, and
// it must be the address the run's key is for.
//
// Phases run as separate processes, so what one learns for a later one (the
// commit the Pi ran, the snapshot and its row counts) goes in a state file,
// cleared by preflight at the start of each release.

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const PHASES = ['preflight', 'rollback_point', 'promote', 'snapshot', 'rehearse', 'deploy', 'verify']
export const APPS = ['home-fairy', 'kasa-sidecar']
const RELEASE_BRANCH = 'main'
const SOURCE_BRANCH = 'dev'
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export class Stop extends Error {}

// ---- pure helpers (unit-tested) -------------------------------------------

/** --target and --phase from argv; both required, phase from the fixed list. */
export function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--target' || a === '--phase') {
      const v = argv[i + 1]
      if (!v || v.startsWith('--')) throw new Stop(`${a} needs a value.`)
      out[a.slice(2)] = v
      i++
    } else {
      throw new Stop(`Unknown argument: ${a}`)
    }
  }
  if (!out.target) throw new Stop('--target is required: the Pi\'s address, so the production gate sees it.')
  if (!out.phase) throw new Stop(`--phase is required: one of ${PHASES.join(', ')}.`)
  if (!PHASES.includes(out.phase)) throw new Stop(`Unknown phase ${out.phase}: one of ${PHASES.join(', ')}.`)
  return out
}

/** The address part of user@address. */
export function addressOf(target) {
  return String(target).slice(String(target).lastIndexOf('@') + 1)
}

/** "name: value" lines from deploy-to-pi.sh --check, as an object. */
export function parseCheck(text) {
  const out = {}
  for (const line of String(text).split('\n')) {
    const m = line.match(/^([A-Za-z0-9_.+-]+): (.*)$/)
    if (m) out[m[1]] = m[2].trim()
  }
  return out
}

/** Whether version `have` ("v24.22.3" or "24.22.3"; Node's or npm's) is at least `floor`. */
export function nodeAtLeast(have, floor) {
  const h = String(have).replace(/^v/, '').split('.').map(Number)
  const f = String(floor).replace(/^>=/, '').split('.').map(Number)
  if (h.some(Number.isNaN) || f.some(Number.isNaN)) return false
  for (let i = 0; i < 3; i++) {
    const a = h[i] ?? 0
    const b = f[i] ?? 0
    if (a !== b) return a > b
  }
  return true
}

/** The Node floor in a server/package.json's text ("engines.node": ">=x.y.z"). */
export function floorFrom(packageJsonText) {
  const node = JSON.parse(packageJsonText)?.engines?.node
  if (!node) throw new Stop('server/package.json names no Node floor (engines.node).')
  return String(node).replace(/^>=\s*/, '')
}

/**
 * The npm floor in a server/package.json's text ("engines.npm"), or '' when it
 * names none: a release from before allowScripts needs no particular npm.
 */
export function npmFloorFrom(packageJsonText) {
  const npm = JSON.parse(packageJsonText)?.engines?.npm
  return npm ? String(npm).replace(/^>=\s*/, '') : ''
}

/** What the toolchain lines say: can the Pi compile a native module? */
export function toolchain(check) {
  const tools = ['make', 'g++', 'python3']
  const missing = tools.filter(t => !check[`tool.${t}`] || check[`tool.${t}`] === 'none')
  return { complete: missing.length === 0, missing }
}

/** Apps not online, from a parsed check. */
export function appsDown(check) {
  return APPS.filter(a => check[`pm2.${a}`] !== 'online')
}

/**
 * What verify makes of one look at the Pi. `misses` says everything that is
 * not as a deployed release would leave it. A release passes only with none.
 * A check run (FAIRY_RELEASE_MODE=check) deploys nothing, so the Pi is still
 * on what is live now: it needs only the first page to answer, and the
 * misses are reported as not live yet, never stopped on.
 */
export function verifyVerdict({ checkRun, check, to, page, api }) {
  const misses = []
  if (check.commit !== to) misses.push(`the Pi is on ${short(check.commit)}, not ${short(to)}`)
  const down = appsDown(check)
  if (down.length) misses.push(`not online: ${down.map(a => `${a} (${check[`pm2.${a}`]})`).join(', ')}`)
  const serving = page === '200' && (api === '200' || api === '401')
  if (!serving) misses.push(`the app answered / with ${page || 'nothing'} and the API with ${api || 'nothing'}`)
  return { ok: checkRun ? page === '200' : misses.length === 0, misses }
}

/**
 * Compare row counts taken before and after. A table that is gone, or that
 * had rows and now has none, is data lost. A count that only fell is reported
 * but allowed: the server's own retention trims logs and history as it runs.
 */
export function compareCounts(before, after) {
  const lost = []
  const fell = []
  const grew = []
  for (const [table, n] of Object.entries(before)) {
    if (!(table in after)) lost.push(`${table} is gone (had ${n} rows)`)
    else if (n > 0 && after[table] === 0) lost.push(`${table} is empty (had ${n} rows)`)
    else if (after[table] < n) fell.push(`${table} ${n} -> ${after[table]}`)
    else if (after[table] > n) grew.push(`${table} ${n} -> ${after[table]}`)
  }
  const added = Object.keys(after).filter(t => !(t in before))
  return { lost, fell, grew, added }
}

/** Columns added or taken away, table by table. */
export function schemaChanges(before, after) {
  const out = []
  for (const [table, cols] of Object.entries(after)) {
    if (!(table in before)) { out.push(`new table ${table}`); continue }
    for (const c of cols) if (!before[table].includes(c)) out.push(`${table}: new column ${c}`)
    for (const c of before[table]) if (!cols.includes(c)) out.push(`${table}: column ${c} removed`)
  }
  for (const table of Object.keys(before)) if (!(table in after)) out.push(`table ${table} removed`)
  return out
}

// ---- running things -------------------------------------------------------

const say = (text = '') => process.stdout.write(`${text}\n`)
const short = sha => (sha || '').slice(0, 7)

function run(cmd, args, { cwd = REPO, input, env, inherit = false, check = true } = {}) {
  const r = spawnSync(cmd, args, {
    cwd, input, env: env ? { ...process.env, ...env } : process.env,
    encoding: 'utf8', stdio: inherit ? ['ignore', 'inherit', 'inherit'] : ['pipe', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  })
  if (r.error) throw new Stop(`${cmd} could not start: ${r.error.message}`)
  if (check && r.status !== 0) {
    const said = `${r.stderr || ''}${r.stdout || ''}`.trim()
    throw new Stop(`${cmd} ${args.join(' ')} failed (exit ${r.status})${said ? `:\n${said}` : ''}`)
  }
  return r
}

const git = (...args) => run('git', args).stdout.trim()
const gitOk = (...args) => run('git', args, { check: false }).status === 0
const piSsh = (args, opts) => run('bash', [path.join(REPO, 'scripts/pi-ssh.sh'), ...args], opts)
const onPi = (script, opts = {}) => piSsh(['run', '--', 'bash -s'], { ...opts, input: script }).stdout

function remoteBranch(name) {
  const r = run('git', ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}`], { check: false })
  return r.status === 0 ? r.stdout.trim() : ''
}

class Release {
  constructor(target, phase) {
    this.target = target
    this.phase = phase
    this.to = process.env.FAIRY_RELEASE_TO_SHA || ''
    this.from = process.env.FAIRY_RELEASE_FROM_SHA || ''
    this.lane = process.env.FAIRY_RELEASE_LANE || ''
    if (!this.to) throw new Stop('FAIRY_RELEASE_TO_SHA is not set: this runs from Code Fairy\'s Release.')
    this.to = git('rev-parse', '--verify', `${this.to}^{commit}`)
    const common = path.resolve(REPO, git('rev-parse', '--git-common-dir'))
    this.stateDir = process.env.FAIRY_RELEASE_STATE || path.join(common, 'pi-release')
    mkdirSync(this.stateDir, { recursive: true })
    this.stateFile = path.join(this.stateDir, 'state.json')
  }

  state() {
    try { return JSON.parse(readFileSync(this.stateFile, 'utf8')) } catch { return {} }
  }

  remember(key, value) {
    const s = this.state()
    s[key] = value
    writeFileSync(this.stateFile, JSON.stringify(s, null, 1))
  }

  recall(key, fallback = '') {
    const s = this.state()
    if (s.to && s.to !== this.to) {
      throw new Stop(`What earlier phases recorded is for ${short(s.to)}, not ${short(this.to)}. Release again from preflight.`)
    }
    return key in s ? s[key] : fallback
  }

  /** The connection must be the run's own key, for the address on the command line. */
  connection() {
    if (!process.env.FAIRY_SSH_KEY) {
      throw new Stop('No SSH key came with this run. Docker Fairy makes one for each Release of a repo on its SSH host (docker-fairy #420); until that is in place a Release can\'t reach the Pi. Nothing has moved.')
    }
    const goesTo = addressOf(piSsh(['target']).stdout.trim())
    if (goesTo !== this.target) {
      throw new Stop(`--target is ${this.target}, but the run's key is for ${goesTo}. Nothing has moved.`)
    }
  }

  check() {
    const r = run('bash', [path.join(REPO, 'deploy-to-pi.sh'), '--target', this.target, '--check'], { check: false })
    if (r.status !== 0) {
      const said = `${r.stderr || ''}${r.stdout || ''}`.trim().replace(/\.$/, '')
      throw new Stop(`Couldn't reach the Pi at ${this.target} with this run's key${said ? `: ${said}` : ''}. `
        + (/Permission denied/.test(said)
          ? 'The Pi refused the key. A Release\'s key lasts 30 minutes, so a run resumed later needs a fresh Release; otherwise check that the Pi still trusts Docker Fairy\'s SSH CA (TrustedUserCAKeys). '
          : '')
        + `Nothing ${this.phase === 'verify' ? 'more ' : ''}has moved in this phase.`)
    }
    return parseCheck(r.stdout)
  }

  snapshotsDir() {
    const given = process.env.FAIRY_RELEASE_SNAPSHOTS
    const scripts = process.env.FAIRY_SCRIPTS_DIR || '/workspace/scripts'
    const d = given || (existsSync(scripts) ? path.join(scripts, '.fairy-backups', 'releases', 'home-fairy')
      : path.join(this.stateDir, 'snapshots'))
    mkdirSync(d, { recursive: true })
    return d
  }
}

// What runs on the Pi to copy its database consistently and count it. It uses
// the better-sqlite3 the running server already has, so the Pi needs nothing new.
const PI_DB = `
DB="\${FAIRY_DB_PATH:-}"
if [ -z "$DB" ] && [ -f ~/home-fairy/server/.env ]; then
  DB=$(sed -n 's/^FAIRY_DB_PATH=//p' ~/home-fairy/server/.env | tail -1 | tr -d "\\"'")
fi
DB="\${DB:-./data/thefairies.sqlite}"
cd ~/home-fairy/server
`

export const COUNT_JS = `
const Database = require('better-sqlite3')
const db = new Database(process.argv[1], { readonly: true, fileMustExist: true })
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name)
const counts = {}, columns = {}
for (const t of tables) {
  counts[t] = db.prepare('SELECT COUNT(*) AS n FROM "' + t.replace(/"/g, '""') + '"').get().n
  columns[t] = db.prepare('SELECT name FROM pragma_table_info(?)').all(t).map(r => r.name)
}
console.log(JSON.stringify({ counts, columns }))
`

// The same counts in Python's own sqlite3, for the Pi, where the app's
// better-sqlite3 build may not load under the Node that is installed.
export const COUNT_PY = `
import json, sqlite3, sys
db = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True)
tables = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
counts, columns = {}, {}
for t in tables:
    counts[t] = db.execute('SELECT COUNT(*) FROM "' + t.replace('"', '""') + '"').fetchone()[0]
    columns[t] = [r[0] for r in db.execute("SELECT name FROM pragma_table_info(?)", (t,))]
print(json.dumps({"counts": counts, "columns": columns}))
`

// A consistent online copy (the WAL's newest commits included), checked, and
// made one plain file: a copy left in WAL mode grows -wal and -shm files
// beside it whenever it is read, which the keep-5 tidy-up never removes.
export const BACKUP_PY = `
import sqlite3, sys
src = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True)
dst = sqlite3.connect(sys.argv[2])
src.backup(dst)
dst.execute("PRAGMA journal_mode = DELETE")
check = dst.execute("PRAGMA quick_check").fetchone()[0]
dst.close()
src.close()
if check != "ok":
    sys.exit("quick_check on the copy says: " + check)
`

function countOnPi(which) {
  const file = which === 'live' ? '$DB' : which
  const out = onPi(`${PI_DB}
if [ ! -f "${file}" ]; then echo '{"missing":true}'; exit 0; fi
python3 - "${file}" <<'PY'
${COUNT_PY}
PY
`)
  return JSON.parse(out.trim().split('\n').pop())
}

function countHere(dbFile, serverDir) {
  const r = run('node', ['-e', COUNT_JS, dbFile], { cwd: serverDir })
  return JSON.parse(r.stdout.trim())
}

// ---- phases ---------------------------------------------------------------

const phases = {
  preflight(rel) {
    writeFileSync(rel.stateFile, JSON.stringify({ to: rel.to }, null, 1))
    rel.connection()
    say(`Releasing ${short(rel.to)} to the Pi at ${rel.target}${rel.lane ? ` (${rel.lane} lane)` : ''}.`)

    git('fetch', '--quiet', 'origin')
    const src = remoteBranch(SOURCE_BRANCH)
    if (src !== rel.to) {
      throw new Stop(`${SOURCE_BRANCH} has moved since this release was worked out (it is at ${short(src) || 'nothing'}, the release is ${short(rel.to)}). Release again.`)
    }
    const main = remoteBranch(RELEASE_BRANCH)
    if (main && !gitOk('merge-base', '--is-ancestor', main, rel.to)) {
      throw new Stop(`${RELEASE_BRANCH} (${short(main)}) has commits ${short(rel.to)} does not, so moving it would take them back. ${RELEASE_BRANCH} only moves forward.`)
    }
    say(main ? `${RELEASE_BRANCH} moves forward only: ${short(main)} -> ${short(rel.to)}.`
      : `First release: ${RELEASE_BRANCH} does not exist yet, and promote creates it at ${short(rel.to)}.`)

    const c = rel.check()
    if (c.checkout) throw new Stop(`The Pi has no checkout: ${c.checkout}.`)
    say(`The Pi (${c.host}) answers, on ${c.commit === 'none' ? 'no commit' : short(c.commit)} (${c.branch}).`)

    const floor = floorFrom(git('show', `${rel.to}:server/package.json`))
    if (!nodeAtLeast(c.node, floor)) {
      throw new Stop(`The Pi runs Node ${c.node}; the release's server needs ${floor} or later. Upgrade Node on the Pi, then release again. Nothing has moved.`)
    }
    say(`Node ${c.node} meets the release's floor, ${floor}.`)

    // npm 11.19 is the first that reads allowScripts, which lets better-sqlite3
    // install without a compiler (npm/cli#9837). deploy-to-pi.sh stops on an
    // older one too, but by then main has been promoted; here nothing has moved.
    const npmFloor = npmFloorFrom(git('show', `${rel.to}:server/package.json`))
    if (npmFloor && !nodeAtLeast(c.npm, npmFloor)) {
      throw new Stop(`The Pi runs npm ${c.npm || 'none'}; the release's server needs npm ${npmFloor} or later, the first that installs better-sqlite3 without a compiler. Upgrade npm on the Pi (npm install -g npm@11), then release again. Nothing has moved.`)
    }
    if (npmFloor) say(`npm ${c.npm} meets the release's floor, ${npmFloor}.`)

    const tc = toolchain(c)
    say(tc.complete
      ? `C++ toolchain: present (${['make', 'g++', 'python3'].map(t => c[`tool.${t}`]).join('; ')}). A native module with no prebuild can compile here.`
      : `C++ toolchain: missing ${tc.missing.join(', ')}. A native module with no prebuild for this Pi would fail to install.`)

    if (Number(c.local_edits || 0) > 0) {
      throw new Stop(`The Pi's checkout has ${c.local_edits} locally edited file(s) besides lockfiles; moving it would lose them. Look at \`git status\` on the Pi. Nothing has moved.`)
    }
    if (c.commit && c.commit !== 'none') {
      if (!gitOk('cat-file', '-e', `${c.commit}^{commit}`)) {
        throw new Stop(`The Pi runs ${short(c.commit)}, which GitHub doesn't have: it would be lost from the Pi's branch. Nothing has moved.`)
      }
      if (!gitOk('merge-base', '--is-ancestor', c.commit, rel.to)) {
        say(`Note: the Pi runs ${short(c.commit)}, which is not part of ${short(rel.to)}; the release replaces it.`)
      }
    }
    const down = appsDown(c)
    if (down.length) say(`Note: not online on the Pi before the release: ${down.join(', ')}.`)
    rel.remember('pi_commit', c.commit === 'none' ? '' : c.commit)
    say('Preflight passed. Nothing has moved.')
  },

  rollback_point(rel) {
    rel.connection()
    let running = rel.recall('pi_commit')
    if (!running) running = rel.check().commit
    if (!running || running === 'none') {
      say('The Pi has no commit yet: there is nothing earlier to go back to.')
      say('Tagged none')
      return
    }
    const tag = `release-before-${new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}-${short(rel.to)}`
    git('tag', tag, running)
    git('push', '--quiet', 'origin', `refs/tags/${tag}`)
    if (rel.from && rel.from !== running) {
      say(`Note: Code Fairy's last release was ${short(rel.from)}, but the Pi runs ${short(running)}; the way back is what the Pi runs.`)
    }
    say(`Tagged ${tag} at ${short(running)}, what the Pi runs now.`)
    say(`Way back: bash deploy-to-pi.sh --target ${rel.target} --ref ${running}`)
  },

  promote(rel) {
    git('fetch', '--quiet', 'origin')
    const main = remoteBranch(RELEASE_BRANCH)
    if (main === rel.to) { say(`${RELEASE_BRANCH} is already at ${short(rel.to)}: nothing to move.`); return }
    if (main && !gitOk('merge-base', '--is-ancestor', main, rel.to)) {
      throw new Stop(`${RELEASE_BRANCH} (${short(main)}) is not behind ${short(rel.to)}: ${RELEASE_BRANCH} only moves forward.`)
    }
    // No --force: git refuses anything but a fast-forward.
    git('push', '--quiet', 'origin', `${rel.to}:refs/heads/${RELEASE_BRANCH}`)
    say(main ? `${RELEASE_BRANCH} moved forward: ${short(main)} -> ${short(rel.to)}.`
      : `First release: ${RELEASE_BRANCH} created at ${short(rel.to)}.`)
  },

  snapshot(rel) {
    rel.connection()
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
    const name = `thefairies-${stamp}-before-${short(rel.to)}.sqlite`
    // Python's own sqlite3, not the app's better-sqlite3: the app's native
    // build is exactly what may not load mid-release (release 7: Node had
    // moved to 26 under a build for 22, and the copy silently never happened).
    const out = onPi(`${PI_DB}
if [ ! -f "$DB" ]; then echo "NO_DATABASE $DB"; exit 0; fi
mkdir -p data/backups
if ! python3 - "$DB" "data/backups/${name}" 2>&1 <<'PY'
${BACKUP_PY}
PY
then rm -f "data/backups/${name}"; echo "BACKUP_FAILED"; exit 0; fi
if [ ! -s "data/backups/${name}" ]; then echo "BACKUP_FAILED: no file was written"; exit 0; fi
ls -1t data/backups/thefairies-*.sqlite 2>/dev/null | tail -n +6 | xargs -r rm -f
echo "SNAPSHOT server/data/backups/${name}"
`)
    if (out.includes('NO_DATABASE')) {
      say('The Pi has no database yet: nothing to copy.')
      rel.remember('snapshot', '')
      return
    }
    if (out.includes('BACKUP_FAILED')) throw new Stop(`The snapshot on the Pi failed, so nothing was copied:\n${out.trim()}`)
    const onPiPath = out.match(/SNAPSHOT (\S+)/)?.[1]
    if (!onPiPath) throw new Stop(`The snapshot on the Pi did not finish:\n${out}`)
    const local = path.join(rel.snapshotsDir(), name)
    piSsh(['get', `home-fairy/${onPiPath}`, local])
    const counted = countOnPi(`./data/backups/${name}`)
    rel.remember('snapshot', local)
    rel.remember('snapshot_on_pi', onPiPath)
    rel.remember('counts', counted.counts)
    rel.remember('columns', counted.columns)
    const rows = Object.values(counted.counts).reduce((a, b) => a + b, 0)
    say(`Snapshot: ${Object.keys(counted.counts).length} tables, ${rows} rows.`)
    say(`On the Pi: ~/home-fairy/${onPiPath} (the last 5 are kept).`)
    say(`Copied here: ${local}`)
  },

  rehearse(rel) {
    const snap = rel.recall('snapshot')
    if (!snap) { say('No database on the Pi yet, so there is nothing to rehearse against.'); return }
    if (!existsSync(snap)) throw new Stop(`The snapshot ${snap} is missing. Release again from preflight.`)
    const work = mkdtempSync(path.join(tmpdir(), 'pi-rehearse-'))
    const tree = path.join(work, 'tree')
    try {
      git('worktree', 'add', '--quiet', '--detach', tree, rel.to)
      say(`Release tree at ${short(rel.to)}; installing the server's dependencies...`)
      run('npm', ['ci', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: path.join(tree, 'server') })
      const copy = path.join(work, 'rehearsal.sqlite')
      copyFileSync(snap, copy)
      const serverDir = path.join(tree, 'server')
      const before = countHere(copy, serverDir)
      run('node', ['--import', 'tsx', '--input-type=module', '-e',
        "const { initDb } = await import('./src/db/index.ts'); initDb()"],
      { cwd: serverDir, env: { FAIRY_DB_PATH: copy, NODE_ENV: 'production' } })
      const after = countHere(copy, serverDir)
      const changes = schemaChanges(before.columns, after.columns)
      const cmp = compareCounts(before.counts, after.counts)
      say('Rehearsal: the release\'s database start-up, run on a copy of the snapshot.')
      say(changes.length ? `Schema: ${changes.join('; ')}.` : 'Schema: no change.')
      if (cmp.grew.length) say(`Rows added: ${cmp.grew.join('; ')}.`)
      if (cmp.fell.length) say(`Rows trimmed: ${cmp.fell.join('; ')}.`)
      const rows = o => Object.values(o).reduce((a, b) => a + b, 0)
      say(`Rows: ${rows(before.counts)} before, ${rows(after.counts)} after.`)
      if (cmp.lost.length) throw new Stop(`The rehearsal lost data: ${cmp.lost.join('; ')}. Nothing has been deployed.`)
      say('Nothing lost.')
    } finally {
      run('git', ['worktree', 'remove', '--force', tree], { check: false })
      rmSync(work, { recursive: true, force: true })
    }
  },

  deploy(rel) {
    rel.connection()
    git('fetch', '--quiet', 'origin')
    const main = remoteBranch(RELEASE_BRANCH)
    if (main !== rel.to) {
      throw new Stop(`${RELEASE_BRANCH} is at ${short(main) || 'nothing'}, not ${short(rel.to)}, the commit this release checked. Nothing has been deployed. Release again.`)
    }
    run('bash', [path.join(REPO, 'deploy-to-pi.sh'), '--target', rel.target, '--ref', rel.to], { inherit: true })
  },

  verify(rel) {
    rel.connection()
    const waitFor = Number(process.env.FAIRY_RELEASE_WAIT_SECONDS || 90)
    const step = Number(process.env.FAIRY_RELEASE_WAIT_STEP || 5)
    const deadline = Date.now() + waitFor * 1000
    const checkRun = process.env.FAIRY_RELEASE_MODE === 'check'
    let c
    let http
    for (;;) {
      c = rel.check()
      http = onPi(`node -e '
        const get = p => fetch("http://127.0.0.1:3001" + p).then(r => r.status, () => 0)
        Promise.all([get("/"), get("/api/system/health")]).then(([page, api]) => console.log("page " + page + " api " + api))
      '`).trim()
      const [, page, api] = http.match(/page (\d+) api (\d+)/) || []
      const v = verifyVerdict({ checkRun, check: c, to: rel.to, page, api })
      if (checkRun) {
        // Nothing was deployed, so there is nothing to wait for: one look.
        say(`Check run: nothing was deployed, so this looks at what the Pi serves now (${short(c.commit)}).`)
        if (!v.ok) throw new Stop(`The app's first page does not answer: ${v.misses.join('; ')}.`)
        say(`The app serves its page (${http}).`)
        if (v.misses.length) say(`Not live yet, as expected before the deploy: ${v.misses.join('; ')}.`)
        return
      }
      if (v.ok) break
      if (Date.now() > deadline) throw new Stop(`After ${waitFor}s: ${v.misses.join('; ')}.`)
      spawnSync('sleep', [String(step)])
    }
    say(`The Pi runs ${short(rel.to)}; ${APPS.join(', ')} are online.`)
    say(`The app serves its page, and its API answers (${http}).`)

    const before = rel.recall('counts', null)
    if (!before) { say('No snapshot to compare the data with.'); return }
    const live = countOnPi('live')
    if (live.missing) throw new Stop('The Pi\'s database is missing after the deploy.')
    const cmp = compareCounts(before, live.counts)
    if (cmp.fell.length) say(`Rows trimmed since the snapshot (the server's own retention): ${cmp.fell.join('; ')}.`)
    if (cmp.lost.length) throw new Stop(`Data lost since the snapshot: ${cmp.lost.join('; ')}. The snapshot is ${rel.recall('snapshot')}.`)
    say(`Data intact: every table from the snapshot is there, none emptied (${Object.keys(live.counts).length} tables).`)
  },
}

export async function main(argv) {
  try {
    const { target, phase } = parseArgs(argv)
    const rel = new Release(target, phase)
    await phases[phase](rel)
    return 0
  } catch (e) {
    if (e instanceof Stop) { say(`STOPPED: ${e.message}`); return 1 }
    throw e
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await main(process.argv.slice(2)))
}
