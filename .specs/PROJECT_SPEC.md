# Project Spec

## Overview
Home Fairy is a home automation control system with a React frontend and Express backend. Controls LIFX lights, Kasa smart plugs/strips (via python-kasa sidecar), Hubitat sensors, Twinkly decorative lights, fairy strips (the owner's Pico W strips: the micro-devices Fairy Strip code, and the longer DotStar strips' older code), and Sonos speakers (directly, through @svrooij/sonos). Includes MTA subway tracking, weather indicators, energy monitoring, motion-based scene automation, and follow-me music.

## Tech Stack
- **Language**: TypeScript (frontend and backend)
- **Frontend**: React 19, Vite, Tailwind CSS v4, Radix UI, react-colorful (HSV picker), TanStack Query, Socket.io client, PWA
- **Backend**: Express 5, better-sqlite3, Socket.io, axios, Zod validation, SunCalc, gtfs-realtime-bindings, @svrooij/sonos
- **Database**: SQLite with WAL mode. Tables: rooms, scenes, scene_rooms, scene_modes, room_auto_scenes, modes, mode_triggers, light_rooms, device_rooms, hub_devices, kasa_devices, sonos_speakers, sonos_auto_play, current_state, logs, device_history, room_activity, notifications, user_actions
- **Package manager**: npm
- **Process manager (production)**: PM2
- Host: a Raspberry Pi on the owner's LAN, reached over SSH (Docker Fairy's SSH host, `"host": "ssh"` in `.fairy-release.json`)
- Framework: React + Vite single-page app, served by the Express server as one Node process under PM2
- **External services (managed by PM2)**:
  - `kasa-sidecar` — Python FastAPI sidecar for Kasa device control (port 3002, source: `server/kasa/`)
- **Sonos**: no separate process. The server talks to each speaker's own UPnP/SOAP interface (port 1400) through `@svrooij/sonos` (`server/src/lib/sonos-devices.ts`, `sonos-client.ts`), with no event subscriptions: every read is a direct request. `speaker-registry.ts` finds the speakers (`SONOS_SPEAKER_HOSTS`, then SSDP, then the last known addresses, then a subnet scan) and reads the household's grouping from any one of them (ZoneGroupTopology). The music-library index is read from the speakers' ContentDirectory and held in memory. Until December 2026 this was the separate `node-sonos-http-api` app on port 3003; `deploy-to-pi.sh` removes it from PM2 if it is still there.

## Project Structure
```
home-fairy/
├── client/          React + Vite + TypeScript + Tailwind CSS v4
│   ├── src/
│   │   ├── pages/          Home, Dashboard, Rooms, RoomDetail, Scenes, SceneEditor, Devices, DeviceDetail, Settings, Watch, Logs, SonosSetup, SonosDetail
│   │   ├── components/     Layout (AppLayout, WatchLayout) + UI + dashboard cards
│   │   ├── hooks/          useToast, useTheme
│   │   └── lib/            api.ts (API client + types), utils.ts
│   └── vite.config.ts      Vite config with PWA + proxy to :3001
├── server/          Express 5 + TypeScript + SQLite (better-sqlite3)
│   ├── src/
│   │   ├── routes/         lifx, rooms, scenes, lights, hubitat, kasa, sonos, motion, system, dashboard
│   │   ├── lib/            lifx-client, hubitat-client, kasa-client, kasa-poller,
│   │   │                   twinkly-client, fairy-device-client (older DotStar code),
│   │   │                   fairy-strip-client (micro-devices /set), fairy-devices (one way to drive either),
│   │   │                   fairy-discovery (finds strips on the network, follows a strip's MAC),
│   │   │                   sonos-client, sonos-manager,
│   │   │                   scene-executor, motion-handler, timer-manager, sun-mode-scheduler,
│   │   │                   weather-client, weather-indicator, mta-client, mta-stops,
│   │   │                   history-collector
│   │   ├── db/             SQLite setup + migrations
│   │   └── index.ts        Express server entry point
│   ├── kasa/               Python FastAPI sidecar for Kasa device management
│   │   ├── main.py         FastAPI app entry point
│   │   ├── device_manager.py  Discovery, connections, polling
│   │   ├── models.py       Pydantic response models
│   │   └── requirements.txt Python dependencies
│   ├── data/               SQLite database (gitignored)
│   └── .env                Environment variables (gitignored)
├── .testing/        Playwright E2E tests (see E2E Tests section below)
└── deploy-to-pi.sh         Deployment script for Raspberry Pi
```

## Conventions

### Code Style
- TypeScript strict mode
- Mobile-first dark theme (slate-950 + emerald/fairy-500 accent)
- Radix UI primitives for interactive components
- TanStack Query for server state management

### File Organization
- Frontend pages in `client/src/pages/`
- Shared types in `client/src/lib/api.ts`
- Backend routes in `server/src/routes/`
- Backend services in `server/src/lib/`

### Testing

#### Unit Tests
- Framework: (not yet configured)
- Test location: (TBD)
- Command: (TBD)
- Naming convention: (TBD)

#### E2E Tests (Playwright)
- Config location: `.testing/playwright.config.ts`
- Test location: `.testing/tests/`
- Page objects location: `.testing/pages/`
- Fixtures location: `.testing/fixtures/`
- Screenshots/traces location: `.testing/results/`
- Visual regression baselines: `.testing/baselines/`
- Command: `npm run test:e2e` (from the repo root or `client/`; extra arguments go after `--`, e.g. `npm run test:e2e -- --reporter=list`)
- Smoke command: `npm run test:e2e -- --grep @smoke`
- Why a script: the config sits in `.testing/`, outside `client/`, so Node cannot find `@playwright/test` (installed in `client/`) from it; the script points `NODE_PATH` at `client/node_modules`
- Browser: the Chromium build that `client/`'s `@playwright/test` names (`npx playwright install chromium` from `client/` after moving Playwright)
- Base URL: `http://localhost:8100` (isolated from production; unmocked API calls go to a dead-port proxy via `VITE_API_PROXY`)
- Browsers: chromium (Mobile 375x812, Desktop 1280x720)

## Commands
```bash
# Development (from root)
npm run dev              # The whole app on one port, $PORT (default 3001): Express serves the API and,
                         # through Vite in middleware mode, the client with hot reload
npm run dev:client       # Standalone Vite on :8000 proxying /api to :3001 (the Playwright suite runs its own on :8100)
npm run dev:server       # Same as npm run dev; FAIRY_DEV_CLIENT=off serves the API only

# Build
npm run build            # Builds both client and server

# Production (Pi)
pm2 start ecosystem.config.cjs
pm2 restart home-fairy
pm2 logs home-fairy

# Tests
npm run test:e2e -- --reporter=list

# Type checking
cd client && npx tsc --noEmit
cd server && npx tsc --noEmit

# Lint (oxlint; config in client/.oxlintrc.json)
cd client && npm run lint

# Deploy to Pi (from the owner's Mac; or press Release in Code Fairy)
bash deploy-to-pi.sh                  # deploy what the Pi's checkout has
bash deploy-to-pi.sh --ref <sha>      # move the Pi to that commit first, then deploy
bash deploy-to-pi.sh --check          # read-only: Node and its floor, npm, architecture and libc, C++ toolchain, PM2, commit

# Release phase logic (unit tests)
npm run test:release
```

## UI/UX Standards
- Component library: Radix UI
- Design tokens: Tailwind CSS v4
- Accessibility standard: WCAG 2.2 AA
- Design: Mobile-first dark theme, Apple Watch view at /watch

## Environment Variables (server/.env)
```
PORT=3001
LIFX_TOKEN=              # LIFX API bearer token
FAIRY_DB_PATH=./data/thefairies.sqlite
HUBITAT_TOKEN=            # Hubitat Maker API token
HUB_BASE_URL=             # Hubitat API base URL (e.g. http://192.168.10.204/apps/api/6/devices)
CORS_ORIGIN=              # Allowed CORS origin
LATITUDE=                 # For weather + sun calculations
LONGITUDE=
OPENWEATHER_API=          # OpenWeather API key
API_TIMEOUT=10000
KASA_SIDECAR_URL=         # Kasa sidecar URL (default: http://127.0.0.1:3002)
SONOS_SPEAKER_HOSTS=      # Optional: Sonos speaker addresses to probe first, comma-separated (when multicast is blocked)
FAIRY_STRIP_HOSTS=        # Optional: Fairy Strip addresses to try before scanning the Pi's own networks, comma-separated
DEV_ADMIN_EMAIL=          # Dev only: the admin made on a database with no users (default dev@home-fairy.test)
DEV_ADMIN_PASSWORD=       # Dev only (default fairy-dev-password)
```

### Development server
Code Fairy starts `npm run dev` with one `PORT` per checkout, and its preview link (`https://<env>.fairy:<host port>`) opens the whole app. `tsx watch` restarts the server for its own files only (`--exclude '../client/**'`): client files hot-reload through Vite, and Vite's temporary config file in `client/node_modules/.vite-temp` would otherwise restart the server over and over. When `NODE_ENV` is not `production` the server also, at start (`server/src/lib/dev-setup.ts`):
- creates or updates the Better Auth tables (production's were made once with `npx auth migrate`, and are left alone);
- makes a dev admin when the database has no users at all, from `DEV_ADMIN_*` or the defaults above;
- trusts sign-in from the page's own address (Origin matching Host or X-Forwarded-Host), besides the fixed list production uses.

## Key Concepts

### Scenes
Scenes contain commands that control multiple devices. Each scene has:
- **rooms**: which rooms it applies to
- **modes**: which time-of-day modes it's available in
- **commands**: array of typed commands (lifx_light, hubitat_device, twinkly, fairy_device, all_off, mode_update, scene_timer, fairy_scene, lifx_effect)
- **auto_activate**: if true, motion sensors can trigger this scene. If false, manual only.
- **active_from/active_to**: seasonal date range (MM-DD format, optional)

### Motion Handling
Hubitat sends webhook events to POST /hubitat. The motion handler:
1. Finds which room the sensor belongs to (from device_rooms table)
2. Checks: room.auto enabled, lux threshold (default 500), night lockout, auto_activate
3. Looks up the designated auto scene for the room+mode from room_auto_scenes table
4. Activates the scene via batch LIFX API calls
5. Starts an inactivity timer (room.timer minutes) when all sensors go inactive
6. One timer per room, not per sensor event

### Night Lockout
Nighttime/Guest Night turns off rooms AND locks them. Locked rooms ignore motion. Unlocks when wake mode is reached (configurable, default: Morning).

### Indicator Lights
- **Subway indicator**: motion sensor triggers → light changes to green/orange/red based on walk-time-aware train status
- **Weather indicator**: periodic or sensor-triggered → light changes colour based on weather condition (customisable colours)

### Sun Mode Scheduler
Automatically transitions modes based on sun position (SunCalc). On server start, catches up to the correct mode. Schedules: nightEnd→Early Morning, dawn→Morning, solarNoon→Afternoon, goldenHour→Evening, dusk→Late Evening, night→Night.

## Common Tasks

### Adding a new scene command type
1. Add to SceneCommand type in `client/src/lib/api.ts`
2. Add to Zod schema in `server/src/routes/scenes.ts`
3. Add execution logic in `server/src/lib/scene-executor.ts`
4. Add UI in scene editor's Devices or Settings tab

### Adding a new API endpoint
1. Add route in appropriate `server/src/routes/*.ts` file
2. Add API method in `client/src/lib/api.ts`
3. Use in a page component with TanStack Query (useQuery/useMutation)

### Modifying the database schema
1. Update the CREATE TABLE statement in `server/src/db/index.ts`
2. Update relevant route interfaces and parseX functions
3. Update frontend types in `client/src/lib/api.ts`
4. Delete and recreate the local database to apply schema changes

## Architecture Notes
- Monorepo: `client/` (React SPA) + `server/` (Express API)
- Client proxies API requests to `:3001` via Vite dev server config
- Real-time updates via Socket.io
- Better Auth for user authentication (email/password, cookie-based sessions, admin plugin for user management)

### Device Routing Convention

Every device type has a dedicated detail route. Links to devices must use the correct route based on device source/type — never a generic `/devices/:id`.

| Device source | Route pattern | ID format | Example |
|---|---|---|---|
| LIFX light | `/lights/:id` | string (UUID) | `/lights/d073d5abcdef` |
| Kasa device | `/devices/kasa/:id` | string (must `encodeURIComponent`) | `/devices/kasa/ABC123...` |
| Hubitat device | `/devices/:id` | number | `/devices/42` |
| Sonos speaker | `/sonos/:speaker` | string (speaker name, must `encodeURIComponent`) | `/sonos/Living%20Room` |

**Rule**: Any API response that includes device IDs intended for linking must also include a `source` field (`'hub'`, `'kasa'`, `'lifx'`, or `'sonos'`) so the frontend can build the correct route. Use the shared `deviceDetailPath(id, source)` helper in `client/src/lib/utils.ts` to generate the link.

**Affected API types**: `PowerDevice`, `BatteryDevice`, `RoomIntelligenceData.devices`, `RoomIntelligenceData.batteryDevices`, `DeviceInsightsData.roomDevices`, `EnergyInsights.deviceCostRanking`.

## Pi Deployment
- Repo location: ~/home-fairy
- Login shell: fish (`~/.config/fish/config.fish`). Remote commands that need bash say `bash -s` or `bash -c`. The ssh-agent starts only in interactive sessions, so scripted ones print nothing extra.
- Node: 24.22.3 or later, the floor the server's dependencies set (`engines` in `server/package.json`; `deploy-to-pi.sh` stops before installing on anything older). 26 matches the development container and the server's Node types.
- npm: 11.19.0 or later (`engines.npm` in `server/package.json`), the first npm that reads `allowScripts` (see **Installing better-sqlite3** below). `deploy-to-pi.sh` stops before installing on anything older, and so does a Release's preflight, before main moves.
- Database driver: after the install, and before anything is built or PM2 reloads, `deploy-to-pi.sh` opens an in-memory database with better-sqlite3 and prints the SQLite version. If that fails it stops, so the running server carries on with the driver it already has loaded; its `node_modules` hold the new install, though, so go back with `deploy-to-pi.sh --ref <the commit before>` before anything restarts it.
- Process manager: PM2 (ecosystem.config.cjs)
- Database: ~/home-fairy/server/data/thefairies.sqlite
- External access: Cloudflare tunnel → home.thefairies.ie
- Hubitat webhook: http://192.168.10.201:3001/hubitat

### Reaching the Pi
- **Connection:** `scripts/pi-ssh.sh` is the only place that knows how to reach the Pi; `deploy-to-pi.sh` and the Release phases go through it. Its file copies (`get`, `put`) stream over plain ssh rather than scp, because the Pi's login shell prints an "Agent pid …" line that scp's protocol takes for an error. Each copy is checked by sha256 before it replaces anything.
- **From Code Fairy** (a Release, or a production session for checks): Docker Fairy's SSH host (docker-fairy #420) gives the run a key and certificate lasting minutes, signed by a CA the Pi trusts (`TrustedUserCAKeys`), in `FAIRY_SSH_TARGET`, `FAIRY_SSH_KEY`, `FAIRY_SSH_CERT` and `FAIRY_SSH_KNOWN_HOSTS`. They are written to a private temporary folder for one call, the host key is checked strictly, and nothing prompts. No key lives in the repo, a `.env` or the environment.
- **Inside a Fairy environment with no key:** it refuses and says so. Nothing is sent.
- **From the owner's Mac** with no `FAIRY_SSH_KEY` set: his own ssh setup, to `queen@192.168.10.201`, as before; `PI_HOST=user@address` sends it to another Pi (e.g. `PI_HOST=bog-witch@home-fairy.local bash deploy-to-pi.sh`). A Release ignores `PI_HOST`.
- **PM2:** `ecosystem.config.cjs` runs `home-fairy` and `kasa-sidecar` from the checkout, so the same file serves every Pi. A deploy deletes the retired `sonos-http-api` app from PM2 if it is still there.
- **Release** (`.fairy-release.json`, every phase `node scripts/pi-release.mjs --target 192.168.10.201 --phase <name>`):
  - preflight: the run's key is present and for 192.168.10.201; dev is still the release; main only moves forward; the Pi answers; its Node and npm meet the release's floors; the C++ toolchain is reported; no local edits or unknown commits on the Pi.
  - rollback_point: tags what the Pi runs (`release-before-…`) and prints the `deploy-to-pi.sh --ref` command that goes back to it.
  - promote: main fast-forwards to the release commit.
  - snapshot: a consistent copy of the Pi's database in `~/home-fairy/server/data/backups/` (last 5 kept), made and counted with Python's own `sqlite3`, never the app's better-sqlite3 (its native build may not load mid-release, e.g. after a Node upgrade). The copy is checked (`quick_check`) and saved as one plain file, then copied down to the environment's release backups, with row counts. A backup that fails stops the phase.
  - rehearse (data lane, when `server/src/db/index.ts` changes): the release commit's `initDb()` on a copy of the snapshot; schema changes and row counts before and after; stops if a table is lost or emptied.
  - deploy: `deploy-to-pi.sh --ref <sha>`: the Pi fetches from GitHub (the repo is public), moves `main` to the commit, then installs, builds and reloads PM2.
  - verify: the Pi runs the commit, the three PM2 apps are online, `/` serves (200) and the API answers (401 without a session), and no table from the snapshot is gone or emptied. In a check run (`FAIRY_RELEASE_MODE=check`, which Code Fairy runs, preflight and verify only, until this setup has completed a release) nothing is deployed, so verify takes one look at what is live: it needs `/` to answer 200, and reports the rest (the Pi's commit, PM2, the API) as not live yet.
- **The production gate:** add `192.168.10.201` to Rules → What this environment counts as production.

## GitHub
Repository: https://github.com/ux-mark/home-fairy

## Known Constraints
- @playwright/test is installed in `client/`: run the E2E suite with `npm run test:e2e`, which lets the config in `.testing/` find it
- SQLite database is local-only — no replication
- Authentication via Better Auth (email/password, admin plugin, 30-day sessions)

### Installing better-sqlite3
- **What:** `server/package.json` pins better-sqlite3 to an exact version (13.2.0) and holds `"allowScripts": {"better-sqlite3": false}`.
- **Why:** 13.0.2 and later ship prebuilt N-API binaries inside the package and have no install script (`"gypfile": false`), so they need no compiler. But an install from the lockfile (`npm ci`, or `npm install` with the lockfile) still runs `node-gyp rebuild` and fails with "not found: make" on a machine with no compiler: the lockfile does not record `gypfile`, so npm invents the build script because a `binding.gyp` is present. That is npm bug [npm/cli#9837](https://github.com/npm/cli/issues/9837) (fixes proposed in npm/cli#10375 and #10061; better-sqlite3's side is WiseLibs/better-sqlite3#1516). `allowScripts` stops npm running that invented script; other packages' scripts (esbuild's) still run.
- **Needs:** npm 11.19 or later, the first to read `allowScripts`. Older npm ignores it and the install fails as above. `engines.npm` says so, and the deploy guards hold the Pi to it.
- **When to remove it:** when a clean `npm ci` in a fresh copy of `server/` without it, and with no compiler on `PATH`, installs and `new (require('better-sqlite3'))(':memory:')` opens: npm has then fixed #9837. Remove `allowScripts` and `engines.npm` together; the guards skip a checkout with no npm floor.
- **No 32-bit linux-arm build:** a Pi running 32-bit Node would compile, and fail without a compiler. The Pi runs linux-arm64 (`deploy-to-pi.sh --check` reports `arch.node`).
- **Moving it:** exact version, installed with `npm install better-sqlite3@<version> --save-exact --before=<a date at least a week ago>`; the lockfile diff should touch only better-sqlite3's own tree.
