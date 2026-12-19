import 'dotenv/config'
import { readFileSync } from 'node:fs'
import express from 'express'
import cors from 'cors'
import { createServer } from 'http'
import { Server as SocketServer } from 'socket.io'
import path from 'path'
import { fileURLToPath } from 'url'
import { initDb, run, getOne, db } from './db/index.js'
import lifxRoutes from './routes/lifx.js'
import roomsRoutes from './routes/rooms.js'
import scenesRoutes from './routes/scenes.js'
import lightsRoutes from './routes/lights.js'
import systemRoutes from './routes/system.js'
import hubitatRoutes from './routes/hubitat.js'
import motionRoutes from './routes/motion.js'
import dashboardRoutes from './routes/dashboard.js'
import kasaRoutes from './routes/kasa.js'
import sonosRoutes from './routes/sonos.js'
import spotifyRoutes from './routes/spotify.js'
import favouritesRoutes from './routes/favourites.js'
import fairylistsRoutes from './routes/fairylists.js'
import deviceLinksRoutes from './routes/device-links.js'
import accessLinksRoutes from './routes/access-links.js'
import accessLinksPublicRoutes from './routes/access-links-public.js'
import userActionsRouter from './routes/user-actions.js'
import settingsRoutes from './routes/settings.js'
import settingsHubitatRoutes from './routes/settings-hubitat.js'
import settingsSpotifyRoutes from './routes/settings-spotify.js'
import * as settingsStore from './lib/settings-store.js'
import { motionHandler } from './lib/motion-handler.js'
import { sunModeScheduler } from './lib/sun-mode-scheduler.js'
import { timeTriggerScheduler } from './lib/time-trigger-scheduler.js'
import { timerManager } from './lib/timer-manager.js'
import { activateScene } from './lib/scene-executor.js'
import { isHushingActive } from './lib/hushing.js'
import { weatherIndicator } from './lib/weather-indicator.js'
import { startHistoryCollector, stopHistoryCollector } from './lib/history-collector.js'
import { notificationService } from './lib/notification-service.js'
import { startKasaPoller, stopKasaPoller } from './lib/kasa-poller.js'
import { sonosManager } from './lib/sonos-manager.js'
import { speakerRegistry } from './lib/speaker-registry.js'
import { log } from './lib/logger.js'
import { setSocketServer } from './lib/socket.js'
import { auth } from './lib/auth.js'
import { toNodeHandler, fromNodeHeaders } from 'better-auth/node'
import { requireAuth } from './middleware/requireAuth.js'
import { ensureAuthTables, ensureDevAdmin, attachViteDev } from './lib/dev-setup.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const PORT = Number(process.env.PORT) || 3001
const CORS_ORIGINS = (process.env.CORS_ORIGIN || 'http://localhost:8000')
  .split(',')
  .map(s => s.trim())
const IS_PRODUCTION = process.env.NODE_ENV === 'production'

// Simple rate limiter for webhook endpoint
const webhookHits = new Map<string, number[]>()
const WEBHOOK_RATE_LIMIT = 120 // max requests per minute
const WEBHOOK_RATE_WINDOW = 60_000 // 1 minute window

function isWebhookRateLimited(ip: string): boolean {
  const now = Date.now()
  const hits = webhookHits.get(ip) ?? []
  const recent = hits.filter(t => now - t < WEBHOOK_RATE_WINDOW)
  recent.push(now)
  webhookHits.set(ip, recent)
  return recent.length > WEBHOOK_RATE_LIMIT
}

// Periodically clean up stale rate-limit entries to prevent unbounded map growth
setInterval(() => {
  const now = Date.now()
  for (const [ip, hits] of webhookHits) {
    const recent = hits.filter(t => now - t < WEBHOOK_RATE_WINDOW)
    if (recent.length === 0) webhookHits.delete(ip)
    else webhookHits.set(ip, recent)
  }
}, 5 * 60_000).unref()

// Validate required environment variables.
// Note: LIFX_TOKEN, HUBITAT_TOKEN, HUB_BASE_URL, LATITUDE, LONGITUDE, and
// OPENWEATHER_API have moved into app_settings (see settings-store.ts) and
// are seeded from env on first boot. They're no longer required to boot —
// integrations that need missing values will fail gracefully when called.
const REQUIRED_ENV: readonly string[] = []
const missing = REQUIRED_ENV.filter(key => !process.env[key])
if (missing.length > 0) {
  console.error(`[startup] Missing required environment variables: ${missing.join(', ')}`)
  console.error('[startup] See .env.example for all required variables')
  process.exit(1)
}

// Initialize database
initDb()

// Hydrate settings cache + seed from env on first boot.
// Order matters: migrations → hydrate → seed → HTTP listen.
settingsStore.hydrate()
settingsStore.seedFromEnvIfMissing()
// After env-seed, guarantee the Hubitat webhook secret exists. The UI no
// longer asks the user to type it (Phase 6, WI #4) — we auto-generate one
// on first boot so the assembled webhook URL the user copies into Hubitat
// is always complete.
settingsStore.ensureHubitatWebhookSecret()
// Phase 7 (WI #4): if an existing user has `SPOTIFY_REDIRECT_URI=https://host/api/spotify/callback`
// in their .env, lift the host part into `spotify.publicBaseUrl` so the new UI
// works without them re-typing the address. Idempotent.
settingsStore.migrateSpotifyPublicBaseUrl()

const app = express()

app.use(cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (same-origin, curl, etc.)
    if (!origin || CORS_ORIGINS.includes(origin)) return callback(null, true)
    callback(null, false)
  },
  credentials: true,
}))

// Better Auth handler — must be before express.json() as it parses its own body
app.all('/api/auth/{*splat}', toNodeHandler(auth))

app.use(express.json({ limit: '100kb' }))

// Public invite routes — no auth required, mounted before protected routes
app.use('/api/invite', accessLinksPublicRoutes)

const httpServer = createServer(app)
const io = new SocketServer(httpServer, {
  cors: { origin: CORS_ORIGINS, credentials: true },
})
setSocketServer(io)

// Mount API routes (all require authentication)
app.use('/api/lifx', requireAuth, lifxRoutes)
app.use('/api/rooms', requireAuth, roomsRoutes)
app.use('/api/scenes', requireAuth, scenesRoutes)
app.use('/api/lights', requireAuth, lightsRoutes)
app.use('/api/system', requireAuth, systemRoutes)
app.use('/api/hubitat', requireAuth, hubitatRoutes)
app.use('/api/motion', requireAuth, motionRoutes)
app.use('/api/dashboard', requireAuth, dashboardRoutes)
app.use('/api/kasa', requireAuth, kasaRoutes)
app.use('/api/sonos', requireAuth, sonosRoutes)
// Spotify router: /auth and /callback are public (OAuth flow); protected routes apply requireAuth internally
app.use('/api/spotify', spotifyRoutes)
app.use('/api/favourites', requireAuth, favouritesRoutes)
app.use('/api/fairylists', requireAuth, fairylistsRoutes)
app.use('/api/device-links', requireAuth, deviceLinksRoutes)
app.use('/api/access-links', requireAuth, accessLinksRoutes)
app.use('/api/user-actions', requireAuth, userActionsRouter)
// Hubitat-specific settings sub-routes (webhook URL + regenerate). Mounted
// before the generic settings router so the `/hubitat/webhook-url` and
// `/hubitat/regenerate-secret` paths don't get swallowed by the
// `/:group` matcher.
app.use('/api/settings/hubitat', requireAuth, settingsHubitatRoutes)
// Spotify-specific settings sub-routes (derived redirect URI + public-base-url
// PUT). Same ordering rationale as Hubitat — must be mounted before the
// generic `/:group` matcher swallows `/spotify/redirect-uri` etc.
app.use('/api/settings/spotify', requireAuth, settingsSpotifyRoutes)
app.use('/api/settings', requireAuth, settingsRoutes)

// Hubitat webhook handler
app.post('/hubitat', async (req, res) => {
  // Validate webhook secret. We never accept unsigned webhooks: if no secret
  // is configured, reject with 503 so callers see "not configured" rather
  // than silently trusting unauthenticated POSTs.
  const { webhookSecret } = settingsStore.getHubitat()
  if (!webhookSecret) {
    console.warn('[hubitat] webhook rejected: HUBITAT webhook secret not configured in Settings')
    res.status(503).json({ error: 'Hubitat webhook secret not configured — set it in Settings' })
    return
  }
  const token = (req.headers['x-hubitat-token'] as string) || (req.query.token as string)
  if (token !== webhookSecret) {
    res.status(401).json({ error: 'Invalid webhook token' })
    return
  }

  const clientIp = req.ip || 'unknown'
  if (isWebhookRateLimited(clientIp)) {
    res.status(429).json({ error: 'Rate limit exceeded' })
    return
  }

  try {
    const raw = req.body
    // Hubitat sends { content: { name, value, displayName, unit, descriptionText } }
    const event = raw.content ?? raw
    if (process.env.DEBUG) console.log('Hubitat event:', JSON.stringify(event))

    const displayName: string = event.displayName ?? event.displayname ?? 'unknown'
    const deviceId: string | null = event.deviceId != null ? String(event.deviceId) : null
    const eventName: string = event.name ?? ''
    const eventValue: string = String(event.value ?? '')

    // Skip events for devices that have been migrated to Kasa direct control
    const kasaMigrated = getOne<{ id: string }>(
      'SELECT id FROM kasa_devices WHERE label = ?',
      [displayName],
    )
    if (kasaMigrated) {
      res.json({ success: true, skipped: true, reason: 'device managed by Kasa sidecar' })
      return
    }

    // Sync device_rooms.device_label if Hubitat device name has changed
    if (deviceId) {
      const deviceRoom = getOne<{ device_label: string }>(
        'SELECT device_label FROM device_rooms WHERE device_id = ?',
        [deviceId],
      )
      if (deviceRoom && deviceRoom.device_label !== displayName) {
        run(
          'UPDATE device_rooms SET device_label = ? WHERE device_id = ?',
          [displayName, deviceId],
        )
        console.log(`[hubitat] Synced device_rooms label: "${deviceRoom.device_label}" → "${displayName}" (device ${deviceId})`)
      }
    }

    // Log the event
    log(`Hubitat: ${displayName} ${eventName} = ${eventValue}`, 'hubitat', null, JSON.stringify(event))

    // Use device ID for hub_devices lookups when available (more robust than label which can change)
    const hubWhereClause = deviceId ? 'id = ?' : 'label = ?'
    const hubWhereParam = deviceId ?? displayName

    // Route events to appropriate handlers
    switch (eventName) {
      case 'motion':
        await motionHandler.handleMotionEvent(
          deviceId,
          displayName,
          eventValue as 'active' | 'inactive',
        )
        break

      case 'temperature':
        // Update temperature in hub_devices attributes (source of truth)
        run(
          `UPDATE hub_devices SET attributes = json_set(COALESCE(attributes, '{}'), '$.temperature', ?), updated_at = datetime('now') WHERE ${hubWhereClause}`,
          [Number(eventValue), hubWhereParam],
        )
        break

      case 'illuminance':
      case 'lux':
        // Update illuminance in hub_devices attributes (source of truth)
        run(
          `UPDATE hub_devices SET attributes = json_set(COALESCE(attributes, '{}'), '$.illuminance', ?), updated_at = datetime('now') WHERE ${hubWhereClause}`,
          [Number(eventValue), hubWhereParam],
        )
        break

      case 'battery': {
        // Update battery level in hub_devices attributes
        run(
          `UPDATE hub_devices SET attributes = json_set(COALESCE(attributes, '{}'), '$.battery', ?), updated_at = datetime('now') WHERE ${hubWhereClause}`,
          [eventValue, hubWhereParam],
        )
        const batteryLevel = Number(eventValue)
        if (batteryLevel < 5) {
          console.error(`Critical battery: ${displayName} at ${batteryLevel}%`)
          log(`Critical battery: ${displayName} at ${batteryLevel}%`, 'battery')
          notificationService.create({
            severity: 'critical',
            category: 'battery',
            title: `${displayName} battery critical`,
            message: `${displayName} at ${batteryLevel}% — replace soon`,
            sourceType: 'sensor',
            sourceId: String(displayName),
            sourceLabel: displayName,
            dedupKey: `battery_critical:${displayName}`,
          })
        } else if (batteryLevel < 15) {
          console.warn(`Low battery: ${displayName} at ${batteryLevel}%`)
          log(`Low battery: ${displayName} at ${batteryLevel}%`, 'battery')
          notificationService.create({
            severity: 'warning',
            category: 'battery',
            title: `${displayName} battery low`,
            message: `${displayName} at ${batteryLevel}%`,
            sourceType: 'sensor',
            sourceId: String(displayName),
            sourceLabel: displayName,
            dedupKey: `battery_low:${displayName}`,
          })
        }
        break
      }

      case 'power': {
        // Smart plug real-time power draw (watts)
        run(
          `UPDATE hub_devices SET attributes = json_set(COALESCE(attributes, '{}'), '$.power', ?), updated_at = datetime('now') WHERE ${hubWhereClause}`,
          [Number(eventValue), hubWhereParam],
        )
        run(
          'INSERT INTO device_history (source, source_id, value) VALUES (?, ?, ?)',
          ['power', displayName, Number(eventValue)],
        )
        break
      }

      case 'energy': {
        // Smart plug cumulative energy usage (kWh)
        run(
          `UPDATE hub_devices SET attributes = json_set(COALESCE(attributes, '{}'), '$.energy', ?), updated_at = datetime('now') WHERE ${hubWhereClause}`,
          [Number(eventValue), hubWhereParam],
        )
        run(
          'INSERT INTO device_history (source, source_id, value) VALUES (?, ?, ?)',
          ['energy', displayName, Number(eventValue)],
        )
        break
      }

      case 'switch': {
        // Track on/off state changes in attributes
        run(
          `UPDATE hub_devices SET attributes = json_set(COALESCE(attributes, '{}'), '$.switch', ?), updated_at = datetime('now') WHERE ${hubWhereClause}`,
          [eventValue, hubWhereParam],
        )
        break
      }
    }

    // Emit to connected clients for real-time UI updates
    io.emit('hubitat:event', event)

    res.json({ success: true })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('Hubitat webhook error:', msg)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// Development: the sign-in tables and a dev admin on a fresh database, and the
// client served by Vite from this server, so the one port is the whole app.
// Production serves the built client below and is left exactly as it was.
let viteDev: { close: () => Promise<void> } | null = null
if (!IS_PRODUCTION) {
  const made = await ensureAuthTables(auth.options)
  if (made.length) console.log(`[dev] Created sign-in tables: ${made.join(', ')}`)
  const devAdmin = await ensureDevAdmin(db, auth)
  if (devAdmin) console.log(`[dev] No users yet — created dev admin ${devAdmin} (password: DEV_ADMIN_PASSWORD, or the default in .specs/PROJECT_SPEC.md)`)
  if (process.env.FAIRY_DEV_CLIENT !== 'off') {
    viteDev = await attachViteDev(app, httpServer, path.join(__dirname, '../../client'))
  }
}

// Serve static files in production
const clientDist = path.join(__dirname, '../../client/dist')
app.use(express.static(clientDist))

// Invite link previews — inject Open Graph meta for iMessage/WhatsApp/social sharing
const indexHtml = (() => {
  try { return readFileSync(path.join(clientDist, 'index.html'), 'utf-8') }
  catch { return '' }
})()

const OG_TITLES = [
  'The Fairies welcome you',
  'You are invited to Home Fairy',
  'A little magic awaits you',
  'Come on in — the fairies are ready',
]

app.get('/invite/:token', (req, res) => {
  if (!indexHtml) { res.sendFile(path.join(clientDist, 'index.html')); return }

  const link = getOne<{ label: string; mode: string }>(
    'SELECT label, mode FROM access_links WHERE token = ?', [req.params.token]
  )

  const name = link?.label || 'Friend'
  const title = OG_TITLES[Math.floor(Math.random() * OG_TITLES.length)]
  const description = link?.mode === 'resident'
    ? `${name}, your new home is ready`
    : `${name}, tap to enter your smart home`

  const protocol = req.headers['x-forwarded-proto'] || 'http'
  const host = req.headers['x-forwarded-host'] || req.headers.host
  const url = `${protocol}://${host}${req.originalUrl}`
  const imageUrl = `${protocol}://${host}/og-invite.svg`

  const ogTags = `
    <meta property="og:title" content="${title}" />
    <meta property="og:description" content="${description}" />
    <meta property="og:type" content="website" />
    <meta property="og:url" content="${url}" />
    <meta property="og:image" content="${imageUrl}" />
    <meta property="og:image:width" content="512" />
    <meta property="og:image:height" content="512" />
    <meta name="twitter:card" content="summary" />
    <meta name="twitter:title" content="${title}" />
    <meta name="twitter:description" content="${description}" />`

  const html = indexHtml
    .replace('<title>Home Fairy</title>', `<title>${title}</title>${ogTags}`)

  res.type('html').send(html)
})

// SPA fallback — serve index.html for any non-API route so client-side routing works
// Express 5 requires named wildcard parameter syntax
app.get('{*path}', (_req, res) => {
  res.sendFile(path.join(clientDist, 'index.html'))
})

// Socket.io authentication middleware
io.use(async (socket, next) => {
  try {
    const session = await auth.api.getSession({
      headers: fromNodeHeaders(socket.request.headers as any),
    })
    if (!session) {
      next(new Error('Unauthorized'))
      return
    }
    ;(socket as any).user = session.user
    next()
  } catch {
    next(new Error('Unauthorized'))
  }
})

// Socket.io connection handling
io.on('connection', (socket) => {
  if (process.env.DEBUG) console.log(`Client connected: ${socket.id}`)
  socket.on('disconnect', () => {
    if (process.env.DEBUG) console.log(`Client disconnected: ${socket.id}`)
  })
})

// Wire notification service to Socket.io for real-time client push
notificationService.setEmitter((event, data) => io.emit(event, data))

// Wire up scene timer expiry — activate the target scene when the timer fires
timerManager.setOnExpire(async (targetScene, sceneName) => {
  if (isHushingActive()) {
    log(`Hushing Home active — suppressing scene timer (${sceneName} -> ${targetScene})`, 'timer')
    return
  }
  try {
    console.log(`Scene timer expired: ${sceneName} -> activating ${targetScene}`)
    log(`Scene timer expired (${sceneName}): activating "${targetScene}"`, 'timer')
    await activateScene(targetScene, new Set(), 'timer')
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error(`Failed to activate scene from timer: ${msg}`)
  }
})

httpServer.listen(PORT, () => {
  console.log(`Home Fairy server running on port ${PORT}`)
  console.log(`CORS origins: ${CORS_ORIGINS.join(', ')}`)
  sunModeScheduler.init(io)
  timeTriggerScheduler.init(io)
  weatherIndicator.start()
  startHistoryCollector()
  startKasaPoller(io)
  sonosManager.setIsRoomLocked((room) => motionHandler.isRoomLocked(room))
  sonosManager.init()
  speakerRegistry.init()
})

// Graceful shutdown
function shutdown(signal: string): void {
  console.log(`[shutdown] Received ${signal}. Shutting down gracefully...`)

  // Safety timeout: force exit if shutdown takes too long
  const forceExit = setTimeout(() => {
    console.error('[shutdown] Shutdown timed out after 5 seconds. Forcing exit.')
    process.exit(1)
  }, 5_000)
  forceExit.unref()

  stopHistoryCollector()
  stopKasaPoller()
  sonosManager.shutdown()
  speakerRegistry.shutdown()
  motionHandler.shutdown()
  weatherIndicator.stop()
  sunModeScheduler.shutdown()
  timeTriggerScheduler.clearTimers()
  viteDev?.close().catch(() => {})

  io.close(() => {
    httpServer.close(() => {
      try {
        db.close()
      } catch {
        // ignore close errors
      }
      console.log('[shutdown] Shutdown complete.')
      process.exit(0)
    })
  })
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

export { io }
