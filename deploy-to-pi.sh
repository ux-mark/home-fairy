#!/bin/bash
set -euo pipefail
# Deploy Home Fairy to the Raspberry Pi, or check it.
#
#   bash deploy-to-pi.sh                  deploy what the Pi's checkout already has
#   bash deploy-to-pi.sh --include-db     ...and copy the local database over the Pi's
#                                         (up to 5 timestamped backups kept on the Pi)
#   bash deploy-to-pi.sh --ref <sha>      move the Pi's checkout to that commit first
#                                         (fetched from GitHub), then deploy it
#   bash deploy-to-pi.sh --check          read-only: Node, the C++ toolchain, PM2 and
#                                         the commit the Pi runs. Changes nothing.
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
      for (const name of ["home-fairy", "kasa-sidecar", "sonos-http-api"]) {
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

# The server's dependencies set a Node floor (server/package.json "engines").
# npm only warns on a mismatch, so stop here rather than deploy a server
# that installs but fails at run time.
NODE_FLOOR=$(node -p "require('./server/package.json').engines.node.replace(/^>=/, '')")
if ! node -e "
  const want = process.argv[1].split('.').map(Number)
  const have = process.versions.node.split('.').map(Number)
  for (let i = 0; i < 3; i++) { if (have[i] !== want[i]) process.exit(have[i] > want[i] ? 0 : 1) }
" "$NODE_FLOOR"; then
  echo "ERROR: the Pi runs Node $(node -v); home-fairy's server needs Node $NODE_FLOOR or later."
  echo "Upgrade Node on the Pi, then deploy again. Nothing was installed or restarted."
  exit 1
fi

echo "Installing Node dependencies..."
npm run install:all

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
echo "Setting up Sonos HTTP API..."
SONOS_DIR="$HOME/node-sonos-http-api"
PATCH_SRC="$HOME/home-fairy/sonos-patches"

if [ ! -d "$SONOS_DIR" ]; then
  echo "   Cloning node-sonos-http-api (jishi upstream)..."
  git clone https://github.com/jishi/node-sonos-http-api.git "$SONOS_DIR"
else
  echo "   Updating node-sonos-http-api..."
  cd "$SONOS_DIR" && git pull && cd ~/home-fairy
fi

# Copy home-fairy's vendored patches into the install and wire patch-package
# so they re-apply on every `npm install`. See sonos-patches/README.md.
echo "   Applying home-fairy patches to node-sonos-http-api..."
mkdir -p "$SONOS_DIR/patches"
cp "$PATCH_SRC"/*.patch "$SONOS_DIR/patches/"
cd "$SONOS_DIR"
if ! grep -q '"patch-package"' package.json; then
  npm install --save-dev patch-package
  node -e '
    const fs = require("fs");
    const p = JSON.parse(fs.readFileSync("package.json", "utf8"));
    p.scripts = p.scripts || {};
    if (p.scripts.postinstall && p.scripts.postinstall !== "patch-package") {
      p.scripts.postinstall = p.scripts.postinstall + " && patch-package";
    } else {
      p.scripts.postinstall = "patch-package";
    }
    fs.writeFileSync("package.json", JSON.stringify(p, null, 2) + "\n");
  '
fi
npm install
cd ~/home-fairy
mkdir -p "$SONOS_DIR/logs"
# Configure Sonos API to use port 3003 (consistent with 3001/3002)
echo '{"port": 3003}' > "$SONOS_DIR/settings.json"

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
pm2 save

echo ""
echo "Running health check..."
sleep 3
HEALTH_OK=true
for app in home-fairy kasa-sidecar sonos-http-api; do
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
