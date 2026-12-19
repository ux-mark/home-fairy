#!/bin/bash
set -e
# Deploy Home Fairy to Raspberry Pi
# Run this from your Mac: bash deploy-to-pi.sh
#
# Database behaviour:
#   By default, the local database is NOT copied to the Pi.
#   Pass --include-db to copy the local database (overwrites Pi database).
#   Up to 5 timestamped backups are kept automatically.

PI_HOST="queen@192.168.10.201"
PI_DIR="/home/queen/home-fairy"
LOCAL_DB="server/data/thefairies.sqlite"
INCLUDE_DB=false

# Parse flags
for arg in "$@"; do
  case "$arg" in
    --include-db) INCLUDE_DB=true ;;
    *) echo "Unknown flag: $arg"; exit 1 ;;
  esac
done

echo "Deploying Home Fairy to Pi"
echo "You'll be asked for your Pi password a few times."
if [ "$INCLUDE_DB" = true ]; then
  echo "Database copy: ENABLED (--include-db)"
else
  echo "Database copy: SKIPPED (pass --include-db to copy)"
fi
echo ""

if [ "$INCLUDE_DB" = true ]; then
  # Back up database on Pi with timestamp, keep last 5
  echo "Step 0: Backing up database on Pi..."
  ssh "$PI_HOST" "cd $PI_DIR/server/data && cp thefairies.sqlite thefairies.sqlite.backup-\$(date +%Y%m%d-%H%M%S) 2>/dev/null || true && ls -1t thefairies.sqlite.backup-* 2>/dev/null | tail -n +6 | xargs rm -f 2>/dev/null || true"

  # Copy database
  echo "Step 1: Copying database to Pi..."
  scp -O "$LOCAL_DB" "$PI_HOST:$PI_DIR/server/data/thefairies.sqlite"
fi

# Run install + build + start on Pi
echo ""
echo "Step 2: Installing, building, and starting on Pi..."
ssh -t "$PI_HOST" bash -s << 'REMOTE'
set -e
cd ~/home-fairy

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
echo "   Open: http://192.168.10.201:3001"
