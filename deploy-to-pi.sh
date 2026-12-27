#!/bin/bash
set -euo pipefail
# Deploy Home Fairy to the Raspberry Pi, or check it.
#
#   bash deploy-to-pi.sh                  deploy what the Pi's checkout already has
#   bash deploy-to-pi.sh --include-db     ...and copy the local database over the Pi's
#                                         (up to 5 timestamped backups kept on the Pi)
#   bash deploy-to-pi.sh --ref <sha>      move the Pi's checkout to that commit first
#                                         (fetched from GitHub), then deploy it
#   bash deploy-to-pi.sh --check          read-only: Node, npm, the architecture, the
#                                         C++ toolchain, PM2 and the commit the Pi
#                                         runs. Changes nothing.
#   --target <address>                    the Pi's address, named so Code Fairy's
#                                         production gate sees it; must match the
#                                         address the connection goes to
#
# How the Pi is reached (from the owner's Mac with his own ssh, or with the
# short-lived key a Code Fairy Release or production session carries) is
# scripts/pi-ssh.sh's business, and only its.

cd "$(dirname "$0")"
PI_SSH="scripts/pi-ssh.sh"
LOCAL_DB="server/data/thefairies.sqlite"
INCLUDE_DB=false
CHECK=false
REF=""
TARGET_ARG=""

while [ $# -gt 0 ]; do
  case "$1" in
    --include-db) INCLUDE_DB=true ;;
    --check) CHECK=true ;;
    --ref) REF="${2:-}"; shift ;;
    --target) TARGET_ARG="${2:-}"; shift ;;
    *) echo "Unknown flag: $1"; exit 1 ;;
  esac
  shift
done

if [ -n "$REF" ] && ! [[ "$REF" =~ ^[0-9a-f]{7,40}$ ]]; then
  echo "ERROR: --ref takes a commit sha, not '$REF'."; exit 1
fi
if [ "$CHECK" = true ] && { [ "$INCLUDE_DB" = true ] || [ -n "$REF" ]; }; then
  echo "ERROR: --check changes nothing, so it takes no --include-db or --ref."; exit 1
fi

PI_TARGET="$(bash "$PI_SSH" target)"
PI_ADDRESS="${PI_TARGET#*@}"
if [ -n "$TARGET_ARG" ] && [ "$TARGET_ARG" != "$PI_ADDRESS" ]; then
  echo "ERROR: --target says $TARGET_ARG, but the connection goes to $PI_ADDRESS. Nothing was sent."
  exit 1
fi

# The floor the server's dependencies set (server/package.json "engines").
NODE_FLOOR="$(node -p "require('./server/package.json').engines.node.replace(/^>=/, '')" 2>/dev/null \
  || sed -n 's/.*"node": *">=\([0-9.]*\)".*/\1/p' server/package.json)"

if [ "$CHECK" = true ]; then
  # Read-only. Every line is "name: value", so a Release can read it too.
  bash "$PI_SSH" run -- "NODE_FLOOR='$NODE_FLOOR' bash -s" << 'CHECK'
cd ~/home-fairy 2>/dev/null || { echo "checkout: missing (~/home-fairy)"; exit 0; }
echo "host: $(hostname)"
echo "node: $(node -v 2>/dev/null || echo none)"
echo "node_floor: $NODE_FLOOR"
if command -v node >/dev/null 2>&1 && node -e "
  const want = process.argv[1].split('.').map(Number)
  const have = process.versions.node.split('.').map(Number)
  for (let i = 0; i < 3; i++) { if (have[i] !== want[i]) process.exit(have[i] > want[i] ? 0 : 1) }
" "$NODE_FLOOR"; then echo "node_ok: yes"; else echo "node_ok: no"; fi
echo "npm: $(npm -v 2>/dev/null || echo none)"
# Which native binaries can load: Node's own architecture decides (a Pi can run
# a 64-bit kernel under 32-bit software), and the C library (glibc or musl).
echo "arch.node: $(node -p 'process.platform + "-" + process.arch' 2>/dev/null || echo none)"
echo "arch.kernel: $(uname -m)"
echo "libc: $(ldd --version 2>&1 | head -1)"
for tool in make g++ python3; do
  if command -v "$tool" >/dev/null 2>&1; then
    echo "tool.$tool: $("$tool" --version 2>&1 | head -1)"
  else
    echo "tool.$tool: none"
  fi
done
echo "commit: $(git rev-parse HEAD 2>/dev/null || echo none)"
echo "branch: $(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo none)"
echo "local_edits: $(git status --porcelain --untracked-files=no 2>/dev/null | grep -vc 'package-lock.json$')"
if command -v pm2 >/dev/null 2>&1; then
  pm2 jlist 2>/dev/null | node -e '
    let s = ""
    process.stdin.on("data", d => { s += d }).on("end", () => {
      let apps = []
      try { apps = JSON.parse(s.slice(s.indexOf("["))) } catch {}
      for (const name of ["home-fairy", "kasa-sidecar"]) {
        const app = apps.find(a => a.name === name)
        console.log(`pm2.${name}: ${app ? app.pm2_env.status : "absent"}`)
      }
    })'
else
  echo "pm2: none"
fi
echo "disk_free: $(df -h ~ | awk 'NR==2 {print $4}')"
CHECK
  exit $?
fi

echo "Deploying Home Fairy to the Pi ($PI_TARGET)"
if [ -z "${FAIRY_SSH_KEY:-}" ]; then
  echo "You may be asked for your Pi password a few times."
fi
if [ "$INCLUDE_DB" = true ]; then
  echo "Database copy: ENABLED (--include-db)"
else
  echo "Database copy: SKIPPED (pass --include-db to copy)"
fi
if [ -n "$REF" ]; then
  echo "Commit: $REF (the Pi's checkout moves to it)"
fi
echo ""

if [ "$INCLUDE_DB" = true ]; then
  # Back up database on Pi with timestamp, keep last 5
  echo "Step 0: Backing up database on Pi..."
  bash "$PI_SSH" run -- "cd ~/home-fairy/server/data && cp thefairies.sqlite thefairies.sqlite.backup-\$(date +%Y%m%d-%H%M%S) 2>/dev/null || true && ls -1t thefairies.sqlite.backup-* 2>/dev/null | tail -n +6 | xargs rm -f 2>/dev/null || true"

  # Copy database
  echo "Step 1: Copying database to Pi..."
  bash "$PI_SSH" put "$LOCAL_DB" "home-fairy/server/data/thefairies.sqlite"
fi

# Run install + build + start on Pi
echo ""
echo "Step 2: Installing, building, and starting on Pi..."
bash "$PI_SSH" run -- "PI_REF='$REF' bash -s" << 'REMOTE'
set -e
cd ~/home-fairy

if [ -n "$PI_REF" ]; then
  echo "Moving the Pi's checkout to $PI_REF..."
  git fetch --quiet origin
  if ! git cat-file -e "$PI_REF^{commit}" 2>/dev/null; then
    echo "ERROR: GitHub has no commit $PI_REF. Nothing was installed or restarted."
    exit 1
  fi
  # Lockfile drift from an earlier npm install is the only local change put
  # back silently; anything else someone edited on the Pi stops the deploy.
  EDITS=$(git status --porcelain --untracked-files=no | grep -v 'package-lock.json$' || true)
  if [ -n "$EDITS" ]; then
    echo "ERROR: the Pi's checkout has local edits, which moving it would lose:"
    echo "$EDITS"
    echo "Nothing was installed or restarted."
    exit 1
  fi
  git ls-files -z '*package-lock.json' | xargs -0 -r git checkout --quiet --
  git checkout --quiet -B main "$PI_REF"
  git branch --quiet --set-upstream-to=origin/main main 2>/dev/null || true
  echo "   Now at $(git rev-parse --short HEAD)"
fi

# at_least <have> <floor>: whether version <have> (x.y.z, a leading v allowed)
# is <floor> or later.
at_least() {
  node -e "
    const [have, want] = process.argv.slice(1).map(v => v.replace(/^v/, '').split('.').map(Number))
    if ([...have, ...want].some(Number.isNaN)) process.exit(1)
    for (let i = 0; i < 3; i++) { if ((have[i] ?? 0) !== (want[i] ?? 0)) process.exit((have[i] ?? 0) > (want[i] ?? 0) ? 0 : 1) }
  " "$1" "$2"
}

# The server's dependencies set a Node floor (server/package.json "engines").
# npm only warns on a mismatch, so stop here rather than deploy a server
# that installs but fails at run time.
NODE_FLOOR=$(node -p "require('./server/package.json').engines.node.replace(/^>=/, '')")
if ! at_least "$(node -v)" "$NODE_FLOOR"; then
  echo "ERROR: the Pi runs Node $(node -v); home-fairy's server needs Node $NODE_FLOOR or later."
  echo "Upgrade Node on the Pi, then deploy again. Nothing was installed or restarted."
  exit 1
fi

# And an npm floor ("engines.npm"): npm 11.19 is the first to read
# "allowScripts", which stops it compiling better-sqlite3 on an install from
# the lockfile (npm/cli#9837). An older npm would try, and fail half-way
# through the install on a Pi with no compiler. A checkout that names no npm
# floor has no allowScripts either, so there is nothing to check.
NPM_FLOOR=$(node -p "((require('./server/package.json').engines || {}).npm || '').replace(/^>=\s*/, '')")
NPM_HAVE=$(npm -v 2>/dev/null || echo none)
if [ -n "$NPM_FLOOR" ] && ! at_least "$NPM_HAVE" "$NPM_FLOOR"; then
  echo "ERROR: the Pi runs npm $NPM_HAVE; home-fairy's server needs npm $NPM_FLOOR or later,"
  echo "the first that installs better-sqlite3 without a compiler (its allowScripts setting)."
  echo "Upgrade npm on the Pi (npm install -g npm@11), then deploy again. Nothing was installed or restarted."
  exit 1
fi

echo "Installing Node dependencies..."
npm run install:all

# Every save goes through better-sqlite3, so it must load before anything is
# built or reloaded. Opening a database is the test: require() alone does not
# load the native binary. If it fails, stop here: the build and the PM2 reload
# are skipped, so the running server carries on with the driver it already
# has loaded.
echo ""
echo "Checking the database driver loads..."
if ! DRIVER=$(cd server && node -e "
  try {
    const Database = require('better-sqlite3')
    const db = new Database(':memory:')
    console.log(db.prepare('SELECT sqlite_version() AS v').get().v)
    db.close()
  } catch (err) {
    console.log(err && err.message ? err.message : String(err))
    process.exit(1)
  }
" 2>&1); then
  echo "ERROR: better-sqlite3 does not load on the Pi after the install:"
  echo "$DRIVER" | head -n 5 | sed 's/^/   /'
  echo "Nothing was built or restarted: the running server carries on as it was."
  echo "Its node_modules now hold this install, though, so go back before anything restarts it:"
  echo "bash deploy-to-pi.sh --ref <the commit it ran before> (a Release printed it as its Way back)."
  exit 1
fi
echo "   better-sqlite3 loads (SQLite $DRIVER)"

echo ""
echo "Setting up Kasa sidecar Python environment..."
cd server/kasa
if [ ! -d "venv" ]; then
  python3 -m venv venv
  echo "   Created Python venv"
fi
venv/bin/pip install -q -r requirements.txt
echo "   Python dependencies installed"
cd ~/home-fairy

echo ""
echo "Building client..."
cd client && npx vite build && cd ..

echo ""
echo "Building server..."
cd server && npx tsc && cd ..

echo ""
echo "Creating logs directory..."
mkdir -p server/logs

echo ""
echo "Setting up PM2..."
which pm2 > /dev/null 2>&1 || sudo npm install -g pm2

echo ""
echo "Starting services..."
# startOrReload: starts apps not yet running, reloads ones that are.
# Touches only apps in this ecosystem file — leaves unrelated PM2 apps alone
# (this Pi also runs code-fairy and coding-fairy under the same daemon).
pm2 startOrReload ecosystem.config.cjs --update-env
# The server talks to the Sonos speakers itself now. Retire the separate
# node-sonos-http-api app if an earlier deploy left it running; its folder
# (~/node-sonos-http-api) is left where it is.
if pm2 describe sonos-http-api > /dev/null 2>&1; then
  echo "   Retiring the old sonos-http-api app..."
  pm2 delete sonos-http-api
fi
pm2 save

echo ""
echo "Running health check..."
sleep 3
HEALTH_OK=true
for app in home-fairy kasa-sidecar; do
  if pm2 jlist 2>/dev/null | grep -q "\"name\":\"$app\".*\"status\":\"online\""; then
    echo "  $app: online"
  else
    echo "  $app: NOT ONLINE (check: pm2 logs $app)"
    HEALTH_OK=false
  fi
done
if [ "$HEALTH_OK" != true ]; then
  echo "WARNING: one or more services failed health check."
fi

echo ""
echo "Done! App running at http://$(hostname -I | awk '{print $1}'):3001"
pm2 status
REMOTE

echo ""
echo "Deployment complete!"
echo "   Open: http://$PI_ADDRESS:3001"
