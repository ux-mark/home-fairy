import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import axios from 'axios'
import { createHash } from 'crypto'
import { mkdirSync, readFileSync, readdirSync, unlinkSync } from 'fs'
import { readFile, writeFile, readdir, stat, unlink, utimes } from 'fs/promises'
import { join } from 'path'
import { db, getAll, getOne, run } from '../db/index.js'
import { sonosClient, type SonosZone } from '../lib/sonos-client.js'
import { speakerRegistry, withSpeakerByRoom, SpeakerNotFoundError } from '../lib/speaker-registry.js'
import { musicBrainzClient, type ArtistCountryRow } from '../lib/musicbrainz-client.js'
import { spotifyClient } from '../lib/spotify-client.js'
import { sonosManager } from '../lib/sonos-manager.js'
import { unreachableSpeakers } from '../lib/sonos-reach.js'
import { emit } from '../lib/socket.js'
import { findPodcastFeedUrl, getLatestEpisodeUrl } from '../lib/podcast-resolver.js'
import { classifySourceUri } from '../lib/source-uri.js'
import { queueItemOnSpeaker, playSpotifyNext } from '../lib/sonos-queue.js'

const IS_PRODUCTION = process.env.NODE_ENV === 'production'

const router = Router()

// ── Album art disk cache ──────────────────────────────────────────────────────

const ART_CACHE_DIR = join(process.cwd(), 'data', 'art-cache')
// Create cache directory on module load — recursive so it works even if data/ doesn't exist yet
mkdirSync(ART_CACHE_DIR, { recursive: true })

function artCachePath(url: string): { imgPath: string; metaPath: string } {
  const hash = createHash('sha256').update(url).digest('hex')
  return {
    imgPath: join(ART_CACHE_DIR, hash),
    metaPath: join(ART_CACHE_DIR, `${hash}.meta.json`),
  }
}

/**
 * Sweep art-cache entries whose source URL points to an IP that is no longer
 * a known Sonos speaker. After a DHCP lease change, those entries are dead
 * weight — they'll never be hit again because the URLs they're keyed off no
 * longer appear in any /zones response. Runs once on startup, after the
 * SpeakerRegistry has had a chance to discover speakers.
 */
function sweepStaleArtCache(): void {
  try {
    const validIps = new Set(speakerRegistry.list().map(s => s.ip))
    if (validIps.size === 0) return  // registry not warm yet — try again later
    let removed = 0
    for (const file of readdirSync(ART_CACHE_DIR)) {
      if (!file.endsWith('.meta.json')) continue
      const metaPath = join(ART_CACHE_DIR, file)
      try {
        const meta = JSON.parse(readFileSync(metaPath, 'utf-8')) as { url?: string }
        if (typeof meta.url !== 'string') continue
        const m = meta.url.match(/^https?:\/\/([\d.]+):/i)
        if (!m) continue  // non-IP URL (e.g. https://i.scdn.co); leave alone
        if (validIps.has(m[1])) continue  // still a known speaker
        // Stale entry — drop the meta and the binary
        const imgPath = metaPath.replace(/\.meta\.json$/, '')
        try { unlinkSync(metaPath) } catch { /* already gone */ }
        try { unlinkSync(imgPath) } catch { /* already gone */ }
        removed++
      } catch { /* corrupt meta — skip */ }
    }
    if (removed > 0) {
      console.log(`[ArtCache] swept ${removed} stale entries pointing to unknown speaker IPs`)
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn('[ArtCache] sweep failed:', msg)
  }
}

/**
 * Size-capped LRU eviction. The cache previously grew without bound (489MB /
 * 9 500 files at its worst — larger than the database). Cache hits touch the
 * image's mtime, so sorting by mtime ascending evicts least-recently-used
 * first. Evicts down to 90% of the cap so it doesn't run again immediately.
 */
const ART_CACHE_MAX_BYTES = 100 * 1024 * 1024
const ART_CACHE_LOW_WATER = ART_CACHE_MAX_BYTES * 0.9
let evictionRunning = false

async function evictArtCacheOverCap(): Promise<void> {
  if (evictionRunning) return
  evictionRunning = true
  try {
    const entries: Array<{ imgPath: string; metaPath: string; bytes: number; mtimeMs: number }> = []
    let totalBytes = 0
    for (const file of await readdir(ART_CACHE_DIR)) {
      if (file.endsWith('.meta.json')) continue
      const imgPath = join(ART_CACHE_DIR, file)
      try {
        const s = await stat(imgPath)
        if (!s.isFile()) continue
        entries.push({ imgPath, metaPath: `${imgPath}.meta.json`, bytes: s.size, mtimeMs: s.mtimeMs })
        totalBytes += s.size
      } catch { /* raced with a delete — skip */ }
    }
    if (totalBytes <= ART_CACHE_MAX_BYTES) return

    entries.sort((a, b) => a.mtimeMs - b.mtimeMs)
    let evicted = 0
    for (const entry of entries) {
      if (totalBytes <= ART_CACHE_LOW_WATER) break
      try { await unlink(entry.imgPath) } catch { /* already gone */ }
      try { await unlink(entry.metaPath) } catch { /* already gone */ }
      totalBytes -= entry.bytes
      evicted++
    }
    console.log(
      `[ArtCache] evicted ${evicted} LRU entries; cache now ~${Math.round(totalBytes / 1024 / 1024)}MB`,
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn('[ArtCache] eviction failed:', msg)
  } finally {
    evictionRunning = false
  }
}

// Re-check the cap opportunistically once enough new bytes have been written.
const EVICTION_CHECK_AFTER_BYTES = 10 * 1024 * 1024
let bytesWrittenSinceCheck = 0

function noteArtCacheWrite(bytes: number): void {
  bytesWrittenSinceCheck += bytes
  if (bytesWrittenSinceCheck >= EVICTION_CHECK_AFTER_BYTES) {
    bytesWrittenSinceCheck = 0
    void evictArtCacheOverCap()
  }
}

// Defer the sweep until after the registry has had time to discover speakers.
// We retry once if the first attempt finds no speakers (registry still warming).
// The LRU eviction pass follows the sweep either way — it doesn't need the
// registry, just the directory.
setTimeout(() => {
  if (speakerRegistry.list().length > 0) {
    sweepStaleArtCache()
    void evictArtCacheOverCap()
  } else {
    setTimeout(() => {
      sweepStaleArtCache()
      void evictArtCacheOverCap()
    }, 30_000).unref()
  }
}, 10_000).unref()

// ── Album art proxy helpers ───────────────────────────────────────────────────

const INTERNAL_IP_RE = /^https?:\/\/(192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|localhost|127\.0\.0\.1)([\/:?]|$)/i

/**
 * Returns any reachable Sonos speaker IP, used by `rewriteAlbumArtUri` to
 * proxy /getaa requests. The art proxy doesn't need a *specific* speaker —
 * any speaker on the network can serve any other speaker's album art via
 * Rincon routing — but it does need one that's actually online right now.
 * The SpeakerRegistry guarantees that.
 */
function anySpeakerIp(): string | null {
  return speakerRegistry.anyIp()
}

/**
 * Send the appropriate HTTP error for an exception thrown by a Sonos route.
 * SpeakerNotFoundError → 404 (the registry could not discover the speaker
 * on the network); everything else → 424 (Sonos API unavailable).
 */
function sendSonosError(res: Response, err: unknown): void {
  const req = res.req
  const uri = (req?.body as { uri?: unknown } | undefined)?.uri
  console.error(
    `[sonos] ${req?.method ?? '?'} ${req?.originalUrl ?? '?'} failed${typeof uri === 'string' ? ` (uri=${uri})` : ''}:`,
    err instanceof Error ? err.message : err,
  )
  if (err instanceof SpeakerNotFoundError) {
    res.status(404).json({ error: err.message })
    return
  }
  const msg = err instanceof Error ? err.message : String(err)
  res.status(424).json({ error: IS_PRODUCTION ? 'Sonos API unavailable' : msg })
}

/**
 * Rewrite a Sonos albumArtUri so it can be fetched by the browser.
 * - Relative /getaa paths are routed to a known Sonos speaker directly
 * - Other relative paths are left out when no speaker is known yet
 * - Internal/private IP addresses are proxied through /api/sonos/art-proxy
 * - External HTTP URLs are also proxied to avoid mixed-content browser blocks
 * - External HTTPS URLs are returned unchanged
 */
// ── Auto-backfill: lazily fetch missing artist images in background ──────────

let nasImageBackfillRunning = false

function triggerNasAutoBackfill(): void {
  if (nasImageBackfillRunning) return
  if (!spotifyClient.isConnected()) return

  const missing = db.prepare(
    "SELECT COUNT(*) as cnt FROM artist_countries WHERE image_url IS NULL AND spotify_artist_id NOT LIKE 'nas:%'",
  ).get() as { cnt: number }
  const missingNas = db.prepare(
    "SELECT COUNT(*) as cnt FROM artist_countries WHERE image_url IS NULL AND spotify_artist_id LIKE 'nas:%'",
  ).get() as { cnt: number }
  if (missing.cnt === 0 && missingNas.cnt === 0) return

  nasImageBackfillRunning = true
  console.log(`[Backfill] Auto-fetching images for ${missing.cnt} Spotify + ${missingNas.cnt} NAS artists...`)

  musicBrainzClient.backfillImages(spotifyClient)
    .then(result => {
      if (result.updated > 0) console.log(`[Backfill] Spotify images: ${result.updated}/${result.total} updated`)
      return musicBrainzClient.backfillNasImages(spotifyClient)
    })
    .then(result => {
      if (result.updated > 0) console.log(`[Backfill] NAS images: ${result.updated}/${result.total} updated`)
    })
    .catch(err => {
      console.error('[Backfill] Auto-backfill failed:', err instanceof Error ? err.message : String(err))
    })
    .finally(() => {
      nasImageBackfillRunning = false
    })
}

/**
 * Rewrite albumArtUri on every item in a queue so the client can fetch the
 * images. Used before emitting `sonos:queue-update` over the socket — without
 * this, socket-pushed updates clobber the query cache with raw /getaa paths
 * and all album art breaks after a mutation.
 */
export function rewriteQueueArt<T extends { albumArtUri?: string }>(items: T[]): T[] {
  return items.map(item => ({ ...item, albumArtUri: rewriteAlbumArtUri(item.albumArtUri) }))
}

function rewriteAlbumArtUri(uri: string | undefined): string | undefined {
  if (!uri) return undefined

  // Relative /getaa path — route directly to a known-reachable Sonos speaker
  // (any speaker serves any other's art). Nothing to show until discovery has
  // found one.
  if (uri.startsWith('/')) {
    const ip = anySpeakerIp()
    if (!ip) return undefined
    return `/api/sonos/art-proxy?url=${encodeURIComponent(`http://${ip}:1400${uri}`)}`
  }

  // Internal/private IP or localhost — must proxy
  if (INTERNAL_IP_RE.test(uri)) {
    return `/api/sonos/art-proxy?url=${encodeURIComponent(uri)}`
  }

  // External HTTP — proxy to avoid mixed-content blocks in HTTPS deployments
  if (uri.startsWith('http://')) {
    return `/api/sonos/art-proxy?url=${encodeURIComponent(uri)}`
  }

  // External HTTPS — proxy for disk caching + PWA offline
  return `/api/sonos/art-proxy?url=${encodeURIComponent(uri)}`
}

// GET /art-proxy — server-side proxy for album art images from internal Sonos IPs
router.get('/art-proxy', async (req: Request, res: Response) => {
  const rawUrl = req.query.url
  const url = typeof rawUrl === 'string' ? rawUrl : undefined

  if (!url) {
    res.status(400).json({ error: 'Missing required query parameter: url' })
    return
  }

  // Only allow http/https schemes
  if (!/^https?:\/\//i.test(url)) {
    res.status(400).json({ error: 'Invalid URL scheme — only http and https are permitted' })
    return
  }

  const { imgPath, metaPath } = artCachePath(url)

  // Serve from disk cache if present. Async I/O — this handler used to do
  // sync reads, blocking the event loop on SD-card latency per request.
  try {
    const [metaRaw, imgStat] = await Promise.all([readFile(metaPath, 'utf-8'), stat(imgPath)])
    if (imgStat.isFile()) {
      const meta = JSON.parse(metaRaw) as { contentType?: string }
      res.set('Content-Type', meta.contentType || 'image/jpeg')
      res.set('Cache-Control', 'public, max-age=31536000, immutable')
      res.sendFile(imgPath)
      // Touch mtime so LRU eviction sees this entry as recently used
      const now = new Date()
      void utimes(imgPath, now, now).catch(() => {})
      return
    }
  } catch {
    // Missing or corrupted cache entry — fall through to re-fetch
  }

  // Fetch from upstream with a generous timeout for slow NAS devices
  try {
    const upstream = await axios.get<Buffer>(url, {
      responseType: 'arraybuffer',
      timeout: 15_000,
      // Don't throw on non-2xx so we can surface a clean error
      validateStatus: status => status < 500,
    })

    if (upstream.status >= 400) {
      res.status(502).json({ error: `Upstream returned ${upstream.status}` })
      return
    }

    const contentType = (upstream.headers['content-type'] as string | undefined) || 'image/jpeg'

    // Write to disk cache (don't block response on failure)
    try {
      await writeFile(imgPath, upstream.data)
      await writeFile(metaPath, JSON.stringify({ contentType, url, cachedAt: new Date().toISOString() }))
      noteArtCacheWrite(upstream.data.byteLength)
    } catch {
      // Cache write failed — not critical, serve the image anyway
    }

    res.set('Content-Type', contentType)
    res.set('Cache-Control', 'public, max-age=31536000, immutable')
    res.send(upstream.data)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(502).json({ error: IS_PRODUCTION ? 'Failed to fetch album art' : msg })
  }
})

// Cache favourites for 5 minutes
let favouritesCache: { data: unknown[]; fetchedAt: number } | null = null
const FAVOURITES_CACHE_TTL = 5 * 60 * 1000

// GET /registry — diagnostic snapshot of the SpeakerRegistry. Shows each
// discovered speaker's room, UUID, IP, model, and lastSeen timestamp. Used
// for verifying that the network discovery is finding all the expected
// speakers and that no IPs are stale. POST /registry/refresh forces a fresh
// SSDP sweep — handy when a speaker's IP just changed.
router.get('/registry', (_req: Request, res: Response) => {
  res.json(speakerRegistry.status())
})

router.post('/registry/refresh', async (_req: Request, res: Response) => {
  await speakerRegistry.refresh()
  res.json(speakerRegistry.status())
})

// GET /zones — list all Sonos speakers/groups
router.get('/zones', async (_req: Request, res: Response) => {
  try {
    const zones = await sonosClient.getZones()
    res.json(zones)
  } catch (err) {
    sendSonosError(res, err)
  }
})

// GET /state/:speaker — get playback state for a speaker
router.get('/state/:speaker', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    const state = await sonosClient.getState(speaker)
    // Inject cached podcast artwork when Sonos reports none
    if (!state.currentTrack.albumArtUri) {
      const podcastArt = sonosManager.getPodcastArt(speaker)
      if (podcastArt) state.currentTrack.albumArtUri = podcastArt
    }
    // Rewrite album art URL so the browser can reach it
    state.currentTrack.albumArtUri = rewriteAlbumArtUri(state.currentTrack.albumArtUri) ?? ''
    res.json(state)
  } catch (err) {
    sendSonosError(res, err)
  }
})

// GET /favourites — list Sonos Favourites (cached)
router.get('/favourites', async (_req: Request, res: Response) => {
  try {
    const now = Date.now()
    if (favouritesCache && now - favouritesCache.fetchedAt < FAVOURITES_CACHE_TTL) {
      res.json(favouritesCache.data)
      return
    }

    const favs = await sonosClient.getFavourites()
    favouritesCache = { data: favs, fetchedAt: now }
    res.json(favs)
  } catch (err) {
    sendSonosError(res, err)
  }
})

// GET /services — list music services the user has in their favourites
router.get('/services', async (_req: Request, res: Response) => {
  try {
    const services = await sonosClient.getUserServices()
    res.json(services)
  } catch (err) {
    sendSonosError(res, err)
  }
})

// GET /follow-me/status — get follow-me state
router.get('/follow-me/status', (_req: Request, res: Response) => {
  res.json(sonosManager.getFollowMeStatus())
})

// POST /follow-me/toggle — toggle global follow-me
const toggleSchema = z.object({ enabled: z.boolean() })

router.post('/follow-me/toggle', (req: Request, res: Response) => {
  try {
    const { enabled } = toggleSchema.parse(req.body)
    run(
      `INSERT INTO current_state (key, value, updated_at)
       VALUES ('pref_sonos_follow_me', ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [String(enabled)],
    )
    res.json({ enabled })
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: err.issues })
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /speakers — list room-to-speaker mappings
router.get('/speakers', (_req: Request, res: Response) => {
  const speakers = getAll<{
    id: number
    room_name: string
    speaker_name: string
    favourite: string | null
    default_volume: number
    created_at: string
  }>('SELECT * FROM sonos_speakers ORDER BY room_name')
  res.json(speakers)
})

// GET /speakers-with-rooms — speaker mappings joined with room icons
router.get('/speakers-with-rooms', (_req: Request, res: Response) => {
  const speakers = getAll<{
    id: number
    room_name: string
    speaker_name: string
    favourite: string | null
    default_volume: number
    created_at: string
    room_icon: string | null
  }>(
    `SELECT ss.*, r.icon AS room_icon
     FROM sonos_speakers ss
     LEFT JOIN rooms r ON r.name = ss.room_name
     ORDER BY ss.room_name`,
  )
  res.json(speakers)
})

// POST /speakers — create/update a speaker mapping
const speakerSchema = z.object({
  room_name: z.string().min(1),
  speaker_name: z.string().min(1),
  favourite: z.string().nullable().optional(),
  default_volume: z.number().int().min(0).max(100).optional().default(25),
})

router.post('/speakers', (req: Request, res: Response) => {
  try {
    const data = speakerSchema.parse(req.body)
    run(
      `INSERT INTO sonos_speakers (room_name, speaker_name, favourite, default_volume)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(room_name) DO UPDATE SET
         speaker_name = excluded.speaker_name,
         favourite = excluded.favourite,
         default_volume = excluded.default_volume`,
      [data.room_name, data.speaker_name, data.favourite ?? null, data.default_volume],
    )
    sonosManager.refreshRoomSpeakerMap()
    const created = getOne('SELECT * FROM sonos_speakers WHERE room_name = ?', [data.room_name])
    res.json(created)
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: err.issues })
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// PUT /speakers/:room — update a speaker mapping
const speakerUpdateSchema = z.object({
  favourite: z.string().nullable().optional(),
  default_volume: z.number().int().min(0).max(100).optional(),
})

router.put('/speakers/:room', (req: Request, res: Response) => {
  try {
    const roomName = req.params.room
    const existing = getOne<{ id: number }>('SELECT id FROM sonos_speakers WHERE room_name = ?', [roomName])
    if (!existing) {
      res.status(404).json({ error: 'Speaker mapping not found' })
      return
    }

    const data = speakerUpdateSchema.parse(req.body)
    const updates: string[] = []
    const params: unknown[] = []

    if (data.favourite !== undefined) {
      updates.push('favourite = ?')
      params.push(data.favourite)
    }
    if (data.default_volume !== undefined) {
      updates.push('default_volume = ?')
      params.push(data.default_volume)
    }

    if (updates.length > 0) {
      params.push(roomName)
      run(`UPDATE sonos_speakers SET ${updates.join(', ')} WHERE room_name = ?`, params)
      sonosManager.refreshRoomSpeakerMap()
    }

    const updated = getOne('SELECT * FROM sonos_speakers WHERE room_name = ?', [roomName])
    res.json(updated)
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: err.issues })
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// DELETE /speakers/:room — remove a speaker mapping
router.delete('/speakers/:room', (req: Request, res: Response) => {
  const roomName = req.params.room
  const result = run('DELETE FROM sonos_speakers WHERE room_name = ?', [roomName])
  sonosManager.refreshRoomSpeakerMap()
  res.json({ deleted: result.changes > 0 })
})

// Raw DB row shape for sonos_auto_play (days_of_week stored as JSON string).
interface AutoPlayDbRow {
  id: number
  room_name: string | null
  mode_name: string | null
  favourite_name: string
  trigger_type: 'mode_change' | 'if_not_playing' | 'if_source_not'
  trigger_value: string | null
  enabled: number
  max_plays: number | null
  podcast_feed_url: string | null
  nas_uri: string | null
  spotify_uri: string | null
  days_of_week: string | null
  time_start: string | null
  time_end: string | null
  [k: string]: unknown
}

// Parse the schedule columns into client-friendly shapes before responding.
function parseAutoPlayRow(row: AutoPlayDbRow | undefined): unknown {
  if (!row) return row
  let days: number[] | null = null
  if (row.days_of_week) {
    try {
      const parsed = JSON.parse(row.days_of_week)
      if (Array.isArray(parsed)) days = parsed as number[]
    } catch {
      days = null
    }
  }
  return { ...row, days_of_week: days }
}

// GET /auto-play — list auto-play rules
router.get('/auto-play', (_req: Request, res: Response) => {
  const rules = getAll<AutoPlayDbRow>(
    // Mode-bound rules first, then time-window rules; tie-break by room.
    "SELECT * FROM sonos_auto_play ORDER BY mode_name IS NULL, mode_name, room_name",
  )
  res.json(rules.map(parseAutoPlayRow))
})

// ── Schedule field schemas (Phase 4) ─────────────────────────────────────────
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/

const daysOfWeekSchema = z
  .array(z.number().int().min(1).max(7))
  .min(1, 'Pick at least one day, or clear your selection to mean every day.')
  .refine(arr => new Set(arr).size === arr.length, { message: 'days_of_week contains duplicates' })

const hhmmSchema = z.string().regex(HHMM_RE, 'Time must be HH:MM (24h)')

// Mode XOR Time-window: exactly one of {mode_name, time-window} must be set.
// `days_of_week` is an optional refinement on either basis. Used on create.
const modeOrTimeRefinement = (
  d: { mode_name?: string | null; time_start?: string | null; time_end?: string | null },
): boolean => {
  const hasMode = !!d.mode_name
  const hasTime = !!d.time_start && !!d.time_end
  return hasMode !== hasTime  // XOR
}
const MODE_OR_TIME_MSG =
  'Pick a mode or a time window — not both, and not neither.'

// POST /auto-play — create a rule
const autoPlaySchema = z.object({
  room_name: z.string().nullable().optional(),
  mode_name: z.string().min(1).nullable().optional(),
  favourite_name: z.string().min(1),
  trigger_type: z.enum(['mode_change', 'if_not_playing', 'if_source_not']),
  trigger_value: z.string().nullable().optional(),
  enabled: z.union([z.boolean(), z.number()]).optional().default(true),
  max_plays: z.number().int().min(1).nullable().optional(),
  podcast_feed_url: z.string().url().nullable().optional(),
  nas_uri: z.string().nullable().optional(),
  spotify_uri: z.string().nullable().optional(),
  days_of_week: daysOfWeekSchema.nullable().optional(),
  time_start: hhmmSchema.nullable().optional(),
  time_end: hhmmSchema.nullable().optional(),
}).refine(
  d => (d.time_start == null) === (d.time_end == null),
  { message: 'Set both start and end times, or leave both blank.', path: ['time_end'] },
).refine(modeOrTimeRefinement, { message: MODE_OR_TIME_MSG, path: ['mode_name'] })

router.post('/auto-play', (req: Request, res: Response) => {
  try {
    const data = autoPlaySchema.parse(req.body)
    // For time-window rules, mode_change is meaningless — coerce to if_not_playing
    // so the trigger semantics stay coherent without a mode session to anchor it.
    const triggerType = data.mode_name == null && data.trigger_type === 'mode_change'
      ? 'if_not_playing'
      : data.trigger_type
    const result = run(
      `INSERT INTO sonos_auto_play (room_name, mode_name, favourite_name, trigger_type, trigger_value, enabled, max_plays, podcast_feed_url, nas_uri, spotify_uri, days_of_week, time_start, time_end)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        data.room_name ?? null,
        data.mode_name ?? null,
        data.favourite_name,
        triggerType,
        data.trigger_value ?? null,
        data.enabled ? 1 : 0,
        data.max_plays ?? null,
        data.podcast_feed_url ?? null,
        data.nas_uri ?? null,
        data.spotify_uri ?? null,
        data.days_of_week ? JSON.stringify(data.days_of_week) : null,
        data.time_start ?? null,
        data.time_end ?? null,
      ],
    )
    const created = getOne<AutoPlayDbRow>('SELECT * FROM sonos_auto_play WHERE id = ?', [result.lastInsertRowid])
    res.status(201).json(parseAutoPlayRow(created))
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: err.issues })
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// PUT /auto-play/:id — update a rule
const autoPlayUpdateSchema = z.object({
  room_name: z.string().nullable().optional(),
  mode_name: z.string().min(1).nullable().optional(),
  favourite_name: z.string().min(1).optional(),
  trigger_type: z.enum(['mode_change', 'if_not_playing', 'if_source_not']).optional(),
  trigger_value: z.string().nullable().optional(),
  enabled: z.union([z.boolean(), z.number()]).optional(),
  max_plays: z.number().int().min(1).nullable().optional(),
  podcast_feed_url: z.string().url().nullable().optional(),
  nas_uri: z.string().nullable().optional(),
  spotify_uri: z.string().nullable().optional(),
  days_of_week: daysOfWeekSchema.nullable().optional(),
  time_start: hhmmSchema.nullable().optional(),
  time_end: hhmmSchema.nullable().optional(),
}).refine(
  d => {
    // Only validate the pair when at least one half is being updated.
    if (d.time_start === undefined && d.time_end === undefined) return true
    const start = d.time_start ?? null
    const end = d.time_end ?? null
    return (start == null) === (end == null)
  },
  { message: 'Set both start and end times, or leave both blank.', path: ['time_end'] },
)

router.put('/auto-play/:id', (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id)
    const existing = getOne<AutoPlayDbRow>('SELECT * FROM sonos_auto_play WHERE id = ?', [id])
    if (!existing) {
      res.status(404).json({ error: 'Auto-play rule not found' })
      return
    }

    const data = autoPlayUpdateSchema.parse(req.body)

    // Enforce mode-XOR-time on the merged shape so partial updates can't sneak
    // a rule into a contradictory state (mode AND time, or neither).
    const mergedMode = data.mode_name !== undefined ? data.mode_name : existing.mode_name
    const mergedStart = data.time_start !== undefined ? data.time_start : existing.time_start
    const mergedEnd = data.time_end !== undefined ? data.time_end : existing.time_end
    if (!modeOrTimeRefinement({ mode_name: mergedMode, time_start: mergedStart, time_end: mergedEnd })) {
      res.status(400).json({ error: [{ message: MODE_OR_TIME_MSG, path: ['mode_name'] }] })
      return
    }

    const updates: string[] = []
    const params: unknown[] = []

    if (data.room_name !== undefined) { updates.push('room_name = ?'); params.push(data.room_name) }
    if (data.mode_name !== undefined) { updates.push('mode_name = ?'); params.push(data.mode_name) }
    if (data.favourite_name !== undefined) { updates.push('favourite_name = ?'); params.push(data.favourite_name) }
    if (data.trigger_type !== undefined) {
      // mode_change only makes sense for mode-bound rules; coerce away when time-window.
      const tt = mergedMode == null && data.trigger_type === 'mode_change' ? 'if_not_playing' : data.trigger_type
      updates.push('trigger_type = ?'); params.push(tt)
    }
    if (data.trigger_value !== undefined) { updates.push('trigger_value = ?'); params.push(data.trigger_value) }
    if (data.enabled !== undefined) { updates.push('enabled = ?'); params.push(data.enabled ? 1 : 0) }
    if (data.max_plays !== undefined) { updates.push('max_plays = ?'); params.push(data.max_plays) }
    if (data.podcast_feed_url !== undefined) { updates.push('podcast_feed_url = ?'); params.push(data.podcast_feed_url) }
    if (data.nas_uri !== undefined) { updates.push('nas_uri = ?'); params.push(data.nas_uri) }
    if (data.spotify_uri !== undefined) { updates.push('spotify_uri = ?'); params.push(data.spotify_uri) }
    if (data.days_of_week !== undefined) {
      updates.push('days_of_week = ?')
      params.push(data.days_of_week ? JSON.stringify(data.days_of_week) : null)
    }
    if (data.time_start !== undefined) { updates.push('time_start = ?'); params.push(data.time_start) }
    if (data.time_end !== undefined) { updates.push('time_end = ?'); params.push(data.time_end) }

    if (updates.length > 0) {
      updates.push("updated_at = datetime('now')")
      params.push(id)
      run(`UPDATE sonos_auto_play SET ${updates.join(', ')} WHERE id = ?`, params)
    }

    const updated = getOne<AutoPlayDbRow>('SELECT * FROM sonos_auto_play WHERE id = ?', [id])
    res.json(parseAutoPlayRow(updated))
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: err.issues })
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// DELETE /auto-play/:id — delete a rule
router.delete('/auto-play/:id', (req: Request, res: Response) => {
  const id = Number(req.params.id)
  const result = run('DELETE FROM sonos_auto_play WHERE id = ?', [id])
  res.json({ deleted: result.changes > 0 })
})

// POST /auto-play/resolve-podcast — detect if a favourite is a podcast and find its RSS feed
router.post('/auto-play/resolve-podcast', async (req: Request, res: Response) => {
  try {
    const { favourite_name } = z.object({ favourite_name: z.string().min(1) }).parse(req.body)

    // Check if this favourite is a podcast container
    const favourites = await sonosClient.getFavourites()
    const fav = favourites.find(f => f.title === favourite_name)
    const isPodcast = fav?.contentClass === 'object.container.podcast'

    if (!isPodcast) {
      res.json({ isPodcast: false, feedUrl: null })
      return
    }

    // Search iTunes for the RSS feed URL
    const podcast = await findPodcastFeedUrl(favourite_name)
    res.json({ isPodcast: true, feedUrl: podcast?.feedUrl ?? null })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// ── Queue management ─────────────────────────────────────────────────────────

const addToQueueSchema = z.object({ uri: z.string().min(1) })
const playNextSchema = z.object({ uri: z.string().min(1) })
const reorderQueueSchema = z.object({ from: z.number().int().min(0), to: z.number().int().min(0) })

// GET /queue/:speaker — get current queue
router.get('/queue/:speaker', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    const queue = await sonosClient.getQueue(speaker)
    const items = queue.map(item => ({
      ...item,
      albumArtUri: rewriteAlbumArtUri(item.albumArtUri),
    }))
    res.json(items)
  } catch (err) {
    sendSonosError(res, err)
  }
})

// POST /queue/:speaker/add — add item to queue (source-aware: spotify, NAS file/container)
router.post('/queue/:speaker/add', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    const parsed = addToQueueSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid request body' })
      return
    }
    const outcome = await queueItemOnSpeaker(speaker, parsed.data.uri, 'append')
    if (outcome.skippedReason) {
      res.status(400).json({ error: outcome.skippedReason })
      return
    }
    emit('sonos:playback-update', { speaker })
    const queue = await sonosClient.getQueue(speaker)
    emit('sonos:queue-update', { speaker, action: 'add', queue: rewriteQueueArt(queue) })
    res.json({ speaker, action: 'add-to-queue' })
  } catch (err) {
    sendSonosError(res, err)
  }
})

// POST /queue/:speaker/playnext — insert item as next track (source-aware)
router.post('/queue/:speaker/playnext', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    const parsed = playNextSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid request body' })
      return
    }
    const outcome = await queueItemOnSpeaker(speaker, parsed.data.uri, 'next')
    if (outcome.skippedReason) {
      res.status(400).json({ error: outcome.skippedReason })
      return
    }
    emit('sonos:playback-update', { speaker })
    const queue = await sonosClient.getQueue(speaker)
    emit('sonos:queue-update', { speaker, action: 'playnext', queue: rewriteQueueArt(queue) })
    res.json({ speaker, action: 'play-next' })
  } catch (err) {
    sendSonosError(res, err)
  }
})

// POST /queue/:speaker/add-album — add all tracks of an album/playlist to queue
const addAlbumSchema = z.object({
  uri: z.string().min(1),
  source: z.enum(['spotify', 'nas']),
})

router.post('/queue/:speaker/add-album', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    const parsed = addAlbumSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid request body' })
      return
    }
    const { uri, source } = parsed.data

    if (source === 'spotify') {
      await sonosClient.playSpotifyUri(speaker, uri, 'queue')
      emit('sonos:playback-update', { speaker })
      const spotifyQueue = await sonosClient.getQueue(speaker)
      emit('sonos:queue-update', { speaker, action: 'add', queue: rewriteQueueArt(spotifyQueue) })
      res.json({ speaker, action: 'add-album-to-queue' })
      return
    }

    // NAS: fetch all tracks and add to queue via SOAP
    const tracks = await sonosClient.getGenreAlbumTracks(uri)
    if (tracks.length === 0) {
      res.status(404).json({ error: 'No tracks found for this album' })
      return
    }

    let queued = 0
    await withSpeakerByRoom(speaker, async ({ ip }) => {
      for (const track of tracks) {
        try {
          await sonosClient.addToQueueSOAP(ip, track.uri)
          queued++
        } catch (err) {
          console.error(`[sonos] add-album: failed to add "${track.title}": ${err instanceof Error ? err.message : err}`)
        }
      }
    })

    emit('sonos:playback-update', { speaker })
    const queue = await sonosClient.getQueue(speaker)
    emit('sonos:queue-update', { speaker, action: 'add', queue: rewriteQueueArt(queue) })
    res.json({ speaker, action: 'add-album-to-queue', tracksQueued: queued })
  } catch (err) {
    sendSonosError(res, err)
  }
})

// POST /queue/:speaker/playnext-album — insert album tracks after current track
router.post('/queue/:speaker/playnext-album', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    const parsed = addAlbumSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid request body' })
      return
    }
    const { uri, source } = parsed.data

    if (source === 'spotify') {
      await playSpotifyNext(speaker, uri)
      emit('sonos:playback-update', { speaker })
      const spotifyQueue = await sonosClient.getQueue(speaker)
      emit('sonos:queue-update', { speaker, action: 'playnext', queue: rewriteQueueArt(spotifyQueue) })
      res.json({ speaker, action: 'playnext-album' })
      return
    }

    // NAS: fetch tracks and add in reverse order so track 1 lands right after current
    const tracks = await sonosClient.getGenreAlbumTracks(uri)
    if (tracks.length === 0) {
      res.status(404).json({ error: 'No tracks found for this album' })
      return
    }

    await withSpeakerByRoom(speaker, async ({ ip }) => {
      for (const track of [...tracks].reverse()) {
        try {
          await sonosClient.playNextSOAP(ip, track.uri)
        } catch (err) {
          console.error(`[sonos] playnext-album: failed for "${track.title}": ${err instanceof Error ? err.message : err}`)
        }
      }
    })

    emit('sonos:playback-update', { speaker })
    const queue = await sonosClient.getQueue(speaker)
    emit('sonos:queue-update', { speaker, action: 'playnext', queue: rewriteQueueArt(queue) })
    res.json({ speaker, action: 'playnext-album' })
  } catch (err) {
    sendSonosError(res, err)
  }
})

// DELETE /queue/:speaker/remove/:index — remove item from queue by index (0-based)
router.delete('/queue/:speaker/remove/:index', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    const rawIndex = Array.isArray(req.params.index) ? req.params.index[0] : req.params.index
    const index = parseInt(rawIndex, 10)
    if (isNaN(index) || index < 0) {
      res.status(400).json({ error: 'index must be a non-negative integer' })
      return
    }
    // Convert 0-based frontend index to 1-based Sonos queue position
    await withSpeakerByRoom(speaker, ({ ip }) => sonosClient.removeFromQueueSOAP(ip, index + 1))
    const queue = await sonosClient.getQueue(speaker)
    emit('sonos:queue-update', { speaker, action: 'remove', queue: rewriteQueueArt(queue) })
    res.json({ speaker, action: 'remove-from-queue', index })
  } catch (err) {
    sendSonosError(res, err)
  }
})

// POST /queue/:speaker/reorder — move item in queue (from/to are 0-based)
router.post('/queue/:speaker/reorder', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    const parsed = reorderQueueSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid request body' })
      return
    }
    const { from, to } = parsed.data
    // Convert 0-based frontend indices to 1-based Sonos positions.
    // ReorderTracksInQueue uses insertBefore semantics:
    //   moving forward (from < to): insertBefore = to + 2 (accounts for index shift after removal)
    //   moving backward (from > to): insertBefore = to + 1
    const startIndex = from + 1
    const insertBefore = from < to ? to + 2 : to + 1
    await withSpeakerByRoom(speaker, ({ ip }) => sonosClient.reorderQueueSOAP(ip, startIndex, insertBefore))
    const queue = await sonosClient.getQueue(speaker)
    emit('sonos:queue-update', { speaker, action: 'reorder', queue: rewriteQueueArt(queue) })
    res.json({ speaker, action: 'reorder-queue', from, to })
  } catch (err) {
    sendSonosError(res, err)
  }
})

// POST /queue/:speaker/seek/:trackNumber — seek to a track in the queue (1-based)
router.post('/queue/:speaker/seek/:trackNumber', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    const rawTrackNumber = Array.isArray(req.params.trackNumber) ? req.params.trackNumber[0] : req.params.trackNumber
    const trackNumber = parseInt(rawTrackNumber, 10)
    if (isNaN(trackNumber) || trackNumber < 1) {
      res.status(400).json({ error: 'trackNumber must be a positive integer' })
      return
    }
    await sonosClient.playQueueTrack(speaker, trackNumber)
    emit('sonos:playback-update', { speaker })
    res.json({ speaker, action: 'seek-to-track', trackNumber })
  } catch (err) {
    sendSonosError(res, err)
  }
})

// DELETE /queue/:speaker/clear — clear the entire queue
router.delete('/queue/:speaker/clear', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    await sonosClient.clearQueue(speaker)
    emit('sonos:queue-update', { speaker, action: 'clear', queue: [] })
    res.json({ speaker, action: 'clear-queue' })
  } catch (err) {
    sendSonosError(res, err)
  }
})

// POST /queue/:speaker/restore — re-add a list of URIs in order (used for Undo Clear)
const restoreQueueSchema = z.object({
  uris: z.array(z.string().min(1)).min(1).max(500),
})

router.post('/queue/:speaker/restore', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    const parsed = restoreQueueSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid request body' })
      return
    }
    // Re-add each URI in order, source-aware so Spotify tracks survive the
    // undo (their x-sonos-spotify: queue URIs need SA_RINCON metadata that
    // only the spotify action provides). Individual failures are swallowed so
    // a single bad URI doesn't abort the entire restore.
    let added = 0
    const failures: string[] = []
    for (const uri of parsed.data.uris) {
      try {
        const outcome = await queueItemOnSpeaker(speaker, uri, 'append')
        if (outcome.queued > 0) added += outcome.queued
        else failures.push(uri)
      } catch {
        failures.push(uri)
      }
    }
    const queue = await sonosClient.getQueue(speaker)
    emit('sonos:queue-update', { speaker, action: 'restore', queue: rewriteQueueArt(queue) })
    res.json({
      speaker,
      action: 'restore-queue',
      added,
      failedCount: failures.length,
    })
  } catch (err) {
    sendSonosError(res, err)
  }
})

// POST /queue/:speaker/save-as-fairylist — batch-add all queue tracks to a fairylist
const saveAsFairylistSchema = z.object({ fairylistId: z.number().int().positive() })

router.post('/queue/:speaker/save-as-fairylist', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    const parsed = saveAsFairylistSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid request body' })
      return
    }
    const { fairylistId } = parsed.data

    // Verify fairylist exists
    const fairylist = db.prepare('SELECT id FROM fairylists WHERE id = ?').get(fairylistId)
    if (!fairylist) {
      res.status(404).json({ error: `Fairylist not found: ${fairylistId}` })
      return
    }

    // Fetch current queue
    const queue = await sonosClient.getQueue(speaker)
    if (!queue || queue.length === 0) {
      res.status(400).json({ error: 'Queue is empty' })
      return
    }

    // Get current max sort_order
    const maxRow = db
      .prepare('SELECT MAX(sort_order) as maxOrder FROM fairylist_items WHERE fairylist_id = ?')
      .get(fairylistId) as { maxOrder: number | null }
    let sortOrder = (maxRow.maxOrder ?? -1) + 1

    // added_by is NOT NULL — omitting it made INSERT OR IGNORE silently drop
    // every row, so this endpoint used to save nothing.
    const userId = (req as { user?: { id?: string } }).user?.id ?? 'fairy-queen'
    const insertItem = db.prepare(`
      INSERT OR IGNORE INTO fairylist_items (fairylist_id, source, source_uri, title, artist, album_art_uri, sort_order, added_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)

    const insertMany = db.transaction((tracks: typeof queue) => {
      for (const track of tracks) {
        // Queue URIs come back Sonos-encoded (x-sonos-spotify:…) — classify
        // and store the canonical form so playback can dispatch on source.
        const { source, normalizedUri } = classifySourceUri(track.uri ?? '')
        insertItem.run(fairylistId, source, normalizedUri, track.title, track.artist ?? null, track.albumArtUri ?? null, sortOrder++, userId)
      }
    })

    insertMany(queue)

    res.json({ added: queue.length, fairylistId })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(424).json({ error: IS_PRODUCTION ? 'Could not save queue' : msg })
  }
})

// ── Genre browsing (via Sonos UPnP SOAP) ─────────────────────────────────────

// GET /library/genres — list all genres from the Sonos music library index
router.get('/library/genres', async (_req: Request, res: Response) => {
  try {
    const genres = await sonosClient.getGenres()
    res.json(genres)
  } catch (err) {
    sendSonosError(res, err)
  }
})

// GET /library/genre/:genre — list albums in a genre (with album art)
router.get('/library/genre/:genre', async (req: Request, res: Response) => {
  try {
    const genre = Array.isArray(req.params.genre) ? req.params.genre[0] : req.params.genre
    const albums = await sonosClient.getGenreAlbums(genre)
    // Proxy album art URIs through our art-proxy
    const result = albums.map(a => ({
      ...a,
      albumArtUri: rewriteAlbumArtUri(a.albumArtUri) ?? '',
    }))
    res.json(result)
  } catch (err) {
    sendSonosError(res, err)
  }
})

// GET /library/genre-album-tracks?objectId= — list tracks in a genre album
router.get('/library/genre-album-tracks', async (req: Request, res: Response) => {
  const objectId = typeof req.query.objectId === 'string' ? req.query.objectId : ''
  if (!objectId) {
    res.status(400).json({ error: 'Missing required query parameter: objectId' })
    return
  }
  try {
    const tracks = await sonosClient.getGenreAlbumTracks(objectId)
    const result = tracks.map(t => ({
      ...t,
      albumArtUri: rewriteAlbumArtUri(t.albumArtUri) ?? '',
    }))
    res.json(result)
  } catch (err) {
    sendSonosError(res, err)
  }
})

// ── NAS library browsing (the speakers' own library index) ──────────────────

// GET /library/status — check if library is loaded
router.get('/library/status', async (_req: Request, res: Response) => {
  try {
    const artists = sonosClient.getLibraryArtists()
    res.json({ available: artists.length > 0, artistCount: artists.length })
  } catch (err) {
    sendSonosError(res, err)
  }
})

// POST /library/reload — trigger library re-index
router.post('/library/reload', async (_req: Request, res: Response) => {
  try {
    const loaded = await sonosClient.ensureLibraryLoaded()
    res.json({ loaded })
  } catch (err) {
    sendSonosError(res, err)
  }
})

// GET /library/artists — list all artists
router.get('/library/artists', (_req: Request, res: Response) => {
  res.json(sonosClient.getLibraryArtists())
})

// GET /library/albums — list all albums (with artwork from Sonos UPnP)
router.get('/library/albums', async (_req: Request, res: Response) => {
  try {
    const albums = await sonosClient.browseAlbumsWithArt()
    res.json(albums.map(a => ({
      ...a,
      albumArtUri: rewriteAlbumArtUri(a.albumArtUri) ?? '',
    })))
  } catch (err) {
    sendSonosError(res, err)
  }
})

// GET /library/artist/:name — list tracks for an artist
router.get('/library/artist/:name', async (req: Request, res: Response) => {
  const name = Array.isArray(req.params.name) ? req.params.name[0] : req.params.name
  const tracks = await sonosClient.getArtistTracks(name)
  res.json(tracks.map(t => ({ ...t, albumArtUri: rewriteAlbumArtUri(t.albumArtUri) ?? '' })))
})

// GET /library/album-tracks?objectId= — list tracks for an album by UPnP objectId
router.get('/library/album-tracks', async (req: Request, res: Response) => {
  const objectId = typeof req.query.objectId === 'string' ? req.query.objectId : ''
  if (!objectId) {
    res.status(400).json({ error: 'Missing required query parameter: objectId' })
    return
  }
  try {
    const tracks = await sonosClient.browseAlbumTracks(objectId)
    res.json(tracks.map(t => ({
      ...t,
      albumArtUri: rewriteAlbumArtUri(t.albumArtUri) ?? '',
    })))
  } catch (err) {
    sendSonosError(res, err)
  }
})

// GET /library/search?q= — search the NAS library
router.get('/library/search', async (req: Request, res: Response) => {
  const rawQ = req.query.q
  const q = typeof rawQ === 'string' ? rawQ.trim() : ''
  if (!q) {
    res.status(400).json({ error: 'Missing required query parameter: q' })
    return
  }
  const result = await sonosClient.searchLibrary(q)
  res.json({
    artists: result.artists.map(a => ({ ...a, albumArtUri: rewriteAlbumArtUri(a.albumArtUri) ?? '' })),
    albums: result.albums.map(a => ({ ...a, albumArtUri: rewriteAlbumArtUri(a.albumArtUri) ?? '' })),
    tracks: result.tracks.map(t => ({ ...t, albumArtUri: rewriteAlbumArtUri(t.albumArtUri) ?? '' })),
  })
})

// GET /library/songs — list all NAS library tracks sorted alphabetically
router.get('/library/songs', async (_req: Request, res: Response) => {
  const tracks = await sonosClient.getAllLibraryTracks()
  res.json(tracks.map(t => ({ ...t, albumArtUri: rewriteAlbumArtUri(t.albumArtUri) ?? '' })))
})

// GET /radio/stations — list available radio stations
router.get('/radio/stations', async (_req: Request, res: Response) => {
  try {
    const stations = await sonosClient.getRadioStations()
    res.json(stations.map(s => ({ ...s, albumArtUri: s.albumArtUri ? rewriteAlbumArtUri(s.albumArtUri) : undefined })))
  } catch (err) {
    sendSonosError(res, err)
  }
})

// POST /play/:speaker — play/resume a speaker
router.post('/play/:speaker', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    await sonosClient.play(speaker)
    emit('sonos:playback-update', { speaker })
    res.json({ speaker, action: 'play' })
  } catch (err) {
    sendSonosError(res, err)
  }
})

// POST /pause/:speaker — pause a speaker
router.post('/pause/:speaker', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    await sonosClient.pause(speaker)
    emit('sonos:playback-update', { speaker })
    res.json({ speaker, action: 'pause' })
  } catch (err) {
    sendSonosError(res, err)
  }
})

// POST /stop/:speaker — stop a speaker
router.post('/stop/:speaker', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    await sonosClient.stop(speaker)
    emit('sonos:playback-update', { speaker })
    res.json({ speaker, action: 'stop' })
  } catch (err) {
    sendSonosError(res, err)
  }
})

// POST /next/:speaker — skip to next track
router.post('/next/:speaker', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    await sonosClient.next(speaker)
    emit('sonos:playback-update', { speaker })
    res.json({ speaker, action: 'next' })
  } catch (err) {
    sendSonosError(res, err)
  }
})

// POST /previous/:speaker — skip to previous track
router.post('/previous/:speaker', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    await sonosClient.previous(speaker)
    emit('sonos:playback-update', { speaker })
    res.json({ speaker, action: 'previous' })
  } catch (err) {
    sendSonosError(res, err)
  }
})

// POST /shuffle/:speaker — enable or disable shuffle
const shuffleSchema = z.object({ enabled: z.boolean() })

router.post('/shuffle/:speaker', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    const { enabled } = shuffleSchema.parse(req.body)
    await sonosClient.shuffle(speaker, enabled)
    emit('sonos:playback-update', { speaker })
    res.json({ speaker, shuffle: enabled })
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: err.issues })
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    res.status(424).json({ error: IS_PRODUCTION ? 'Sonos API unavailable' : msg })
  }
})

// POST /repeat/:speaker — enable or disable repeat (optionally with mode: 'off' | 'all' | 'one')
const repeatSchema = z.object({
  enabled: z.boolean(),
  mode: z.enum(['off', 'all', 'one']).optional(),
})

router.post('/repeat/:speaker', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    const { enabled, mode } = repeatSchema.parse(req.body)
    let resolvedMode: 'off' | 'all' | 'one'
    if (mode === 'one') {
      await sonosClient.repeatOne(speaker)
      resolvedMode = 'one'
    } else if (mode === 'all' || (!mode && enabled)) {
      await sonosClient.repeat(speaker, true)
      resolvedMode = 'all'
    } else {
      await sonosClient.repeat(speaker, false)
      resolvedMode = 'off'
    }
    emit('sonos:playback-update', { speaker })
    res.json({ speaker, repeat: enabled, mode: resolvedMode })
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: err.issues })
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    res.status(424).json({ error: IS_PRODUCTION ? 'Sonos API unavailable' : msg })
  }
})

// POST /seek/:speaker — seek to a position in seconds
const seekSchema = z.object({ seconds: z.number().int().min(0) })

router.post('/seek/:speaker', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    const { seconds } = seekSchema.parse(req.body)
    await sonosClient.seek(speaker, seconds)
    emit('sonos:playback-update', { speaker })
    res.json({ speaker, seconds })
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: err.issues })
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    res.status(424).json({ error: IS_PRODUCTION ? 'Sonos API unavailable' : msg })
  }
})

// POST /play-favourite/:speaker — play a favourite by name on a specific speaker
const playFavouriteSchema = z.object({ name: z.string().min(1) })

router.post('/play-favourite/:speaker', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    const { name } = playFavouriteSchema.parse(req.body)

    // Check if this favourite is a podcast container — if so, resolve the latest episode
    const favourites = favouritesCache ? favouritesCache.data : await sonosClient.getFavourites()
    const fav = (favourites as Array<{ title: string; contentClass?: string; albumArtURI?: string }>).find(f => f.title === name)

    if (fav?.contentClass === 'object.container.podcast') {
      const podcast = await findPodcastFeedUrl(name)
      if (!podcast) {
        res.status(502).json({ error: `Couldn't find podcast feed for "${name}". Check server logs for details.` })
        return
      }
      const episode = await getLatestEpisodeUrl(podcast.feedUrl)
      if (!episode) {
        res.status(502).json({ error: `Couldn't find latest episode for "${name}". Check server logs for details.` })
        return
      }
      // Cache artwork: prefer Sonos favourite's albumArtURI, fall back to iTunes artwork
      const artUrl = fav.albumArtURI ?? podcast.artworkUrl
      if (artUrl) sonosManager.setPodcastArt(speaker, artUrl)
      await sonosClient.setAVTransportURI(speaker, episode.url)
      await sonosClient.play(speaker)
      emit('sonos:playback-update', { speaker })
      res.json({ speaker, favourite: name, episode: episode.title })
      return
    }

    // Non-podcast favourite — clear any cached podcast art for this speaker
    sonosManager.clearPodcastArt(speaker)
    await sonosClient.playFavourite(speaker, name)
    emit('sonos:playback-update', { speaker })
    res.json({ speaker, favourite: name })
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: err.issues })
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    res.status(424).json({ error: IS_PRODUCTION ? 'Sonos API unavailable' : msg })
  }
})

// POST /play-all — play/resume all zone coordinators
router.post('/play-all', async (_req: Request, res: Response) => {
  try {
    const zones = sonosManager.getZones()
    const coordinators = zones.map(z => z.coordinator.roomName)
    await Promise.allSettled(coordinators.map(speaker => sonosClient.play(speaker)))
    emit('sonos:playback-update', { allPlaying: true })
    res.json({ action: 'play', affectedSpeakers: coordinators.length })
  } catch (err) {
    sendSonosError(res, err)
  }
})

// POST /pause-all — pause all zone coordinators
router.post('/pause-all', async (_req: Request, res: Response) => {
  try {
    const zones = sonosManager.getZones()
    const coordinators = zones.map(z => z.coordinator.roomName)
    await Promise.allSettled(coordinators.map(speaker => sonosClient.pause(speaker)))
    emit('sonos:playback-update', { allPaused: true })
    res.json({ action: 'pause', affectedSpeakers: coordinators.length })
  } catch (err) {
    sendSonosError(res, err)
  }
})

// GET /now-playing — aggregate playback state for all configured speakers
router.get('/now-playing', async (_req: Request, res: Response) => {
  try {
    const speakers = getAll<{ room_name: string; speaker_name: string }>('SELECT room_name, speaker_name FROM sonos_speakers ORDER BY room_name')

    // Build a map of speaker name → group info from the in-memory zone cache
    const zones = sonosManager.getZones()
    const groupMap = new Map<string, { coordinator: string; members: string[]; isCoordinator: boolean }>()
    for (const zone of zones) {
      const coordinatorName = zone.coordinator.roomName
      const memberNames = zone.members.map(m => m.roomName)
      // Only mark as grouped when there are multiple members
      if (memberNames.length > 1) {
        for (const member of zone.members) {
          groupMap.set(member.roomName, {
            coordinator: coordinatorName,
            members: memberNames,
            isCoordinator: member.roomName === coordinatorName,
          })
        }
      }
    }

    const results = await Promise.allSettled(
      speakers.map(async ({ room_name, speaker_name }) => {
        const state = await sonosClient.getState(speaker_name)
        // Inject cached podcast artwork when Sonos reports none
        if (!state.currentTrack.albumArtUri) {
          const podcastArt = sonosManager.getPodcastArt(speaker_name)
          if (podcastArt) state.currentTrack.albumArtUri = podcastArt
        }
        // Rewrite album art URL so the browser can reach it
        state.currentTrack.albumArtUri = rewriteAlbumArtUri(state.currentTrack.albumArtUri) ?? ''
        return { roomName: room_name, speakerName: speaker_name, state }
      }),
    )
    const nowPlaying = results.map((result, i) => {
      const speakerName = speakers[i].speaker_name
      const group = groupMap.get(speakerName) ?? null
      if (result.status === 'fulfilled') {
        return { ...result.value, group }
      }
      return {
        roomName: speakers[i].room_name,
        speakerName,
        state: null,
        error: true,
        group,
      }
    })
    res.json(nowPlaying)
  } catch (err) {
    sendSonosError(res, err)
  }
})

// PUT /volume/:speaker — set live speaker volume
const volumeSchema = z.object({ level: z.number().int().min(0).max(100) })

router.put('/volume/:speaker', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    const { level } = volumeSchema.parse(req.body)
    await sonosClient.setVolume(speaker, level)
    emit('sonos:playback-update', { speaker })
    res.json({ speaker, volume: level })
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: err.issues })
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    res.status(424).json({ error: IS_PRODUCTION ? 'Sonos API unavailable' : msg })
  }
})

// PUT /group-volume/:speaker — set group volume (adjusts all members proportionally)
router.put('/group-volume/:speaker', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    const { level } = volumeSchema.parse(req.body)
    await sonosClient.setGroupVolume(speaker, level)
    emit('sonos:playback-update', { speaker })
    res.json({ speaker, groupVolume: level })
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: err.issues })
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    res.status(424).json({ error: IS_PRODUCTION ? 'Sonos API unavailable' : msg })
  }
})

// PUT /mute/:speaker — mute or unmute a speaker
const muteSchema = z.object({ muted: z.boolean() })

router.put('/mute/:speaker', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    const { muted } = muteSchema.parse(req.body)
    if (muted) {
      await sonosClient.mute(speaker)
    } else {
      await sonosClient.unmute(speaker)
    }
    emit('sonos:playback-update', { speaker })
    res.json({ speaker, muted })
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: err.issues })
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    res.status(424).json({ error: IS_PRODUCTION ? 'Sonos API unavailable' : msg })
  }
})

// PUT /mute-all — mute or unmute all zone coordinators
router.put('/mute-all', async (req: Request, res: Response) => {
  try {
    const { muted } = muteSchema.parse(req.body)
    const zones = sonosManager.getZones()
    const coordinators = zones.map(z => z.coordinator.roomName)
    await Promise.allSettled(
      coordinators.map(speaker =>
        muted ? sonosClient.groupMute(speaker) : sonosClient.groupUnmute(speaker),
      ),
    )
    emit('sonos:playback-update', { allMuted: muted })
    res.json({ muted, affectedSpeakers: coordinators.length })
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: err.issues })
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    res.status(424).json({ error: IS_PRODUCTION ? 'Sonos API unavailable' : msg })
  }
})

// GET /play-status — get playback state across all zones (from in-memory cache)
router.get('/play-status', (_req: Request, res: Response) => {
  const zones = sonosManager.getZones()
  let totalSpeakers = 0
  let playingCount = 0
  for (const zone of zones) {
    const memberCount = zone.members.length
    totalSpeakers += memberCount
    if (zone.coordinator.state.playbackState === 'PLAYING') {
      playingCount += memberCount
    }
  }
  res.json({
    anyPlaying: playingCount > 0,
    allPlaying: totalSpeakers > 0 && playingCount === totalSpeakers,
    playingCount,
    totalSpeakers,
  })
})

/**
 * Mute state across all zones, and which of the speakers Home Fairy is set
 * up for are not answering. configuredSpeakers 0 means no Sonos is set up
 * here at all.
 */
function speakerStatus(zones: SonosZone[]) {
  const configured = getAll<{ speaker_name: string }>('SELECT speaker_name FROM sonos_speakers ORDER BY room_name')
    .map(s => s.speaker_name)
  let totalSpeakers = 0
  let mutedCount = 0
  for (const zone of zones) {
    const memberCount = zone.members.length
    totalSpeakers += memberCount
    if (zone.coordinator.state.mute) {
      mutedCount += memberCount
    }
  }
  return {
    allMuted: totalSpeakers > 0 && mutedCount === totalSpeakers,
    mutedCount,
    totalSpeakers,
    configuredSpeakers: configured.length,
    unreachable: unreachableSpeakers(configured, zones),
  }
}

// GET /mute-status — see speakerStatus
router.get('/mute-status', (_req: Request, res: Response) => {
  res.json(speakerStatus(sonosManager.getZones()))
})

// POST /mute-status/refresh — look for the speakers again now (Try again)
router.post('/mute-status/refresh', async (_req: Request, res: Response) => {
  res.json(speakerStatus(await sonosManager.refreshZonesNow()))
})

// GET /speakers/:room/linked-devices — get device links for a speaker room
router.get('/speakers/:room/linked-devices', (req: Request, res: Response) => {
  try {
    const rawRoom = req.params.room
    const roomName = Array.isArray(rawRoom) ? rawRoom[0] : rawRoom
    const links = getAll<{
      id: number
      source_type: string
      source_id: string
      target_type: string
      target_id: string
      link_type: string
      created_at: string
    }>(
      `SELECT * FROM device_links
       WHERE (source_type = 'sonos' AND source_id = ?)
          OR (target_type = 'sonos' AND target_id = ?)
       ORDER BY created_at DESC`,
      [roomName, roomName],
    )
    res.json(links.map(l => ({
      id: l.id,
      sourceType: l.source_type,
      sourceId: l.source_id,
      targetType: l.target_type,
      targetId: l.target_id,
      linkType: l.link_type,
    })))
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// POST /group/:speaker/join/:target — add speaker to target's group
router.post('/group/:speaker/join/:target', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    const target = Array.isArray(req.params.target) ? req.params.target[0] : req.params.target
    await sonosClient.joinGroup(speaker, target)
    emit('sonos:playback-update', { speaker })
    res.json({ speaker, target, action: 'join' })
  } catch (err) {
    sendSonosError(res, err)
  }
})

// POST /group/:speaker/leave — remove speaker from its current group
router.post('/group/:speaker/leave', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    await sonosClient.leaveGroup(speaker)
    emit('sonos:playback-update', { speaker })
    res.json({ speaker, action: 'leave' })
  } catch (err) {
    sendSonosError(res, err)
  }
})

// GET /health — check if Sonos API is reachable
router.get('/health', async (_req: Request, res: Response) => {
  const available = await sonosClient.isAvailable()
  res.json({ available })
})

// POST /test-spotify-playback/:speaker — diagnostic route (dev only)
// Tests whether a Spotify URI plays on a speaker through the linked Spotify account.
// Accepts: { uri: string } — a Spotify URI (spotify:track:..., spotify:playlist:..., spotify:album:...)
// Returns: { played, playbackState, currentTrack, error? }
if (process.env.NODE_ENV !== 'production') {
  router.post('/test-spotify-playback/:speaker', async (req: Request, res: Response) => {
    try {
      const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
      const { uri } = req.body as { uri?: unknown }
      if (typeof uri !== 'string' || !uri.startsWith('spotify:')) {
        res.status(400).json({ error: 'uri must be a Spotify URI (spotify:track:..., spotify:playlist:..., etc.)' })
        return
      }
      const result = await sonosClient.testSpotifyPlayback(speaker, uri)
      res.json(result)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      res.status(502).json({ error: msg })
    }
  })
}

// POST /play-spotify/:speaker — play a Spotify URI through Sonos
// Accepts: { uri: string, action?: 'now' | 'queue' | 'next' }
// All three go straight to the speaker with the SA_RINCON metadata; 'next'
// goes through playSpotifyNext so the speaker resolves the insert position.
router.post('/play-spotify/:speaker', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    const { uri, action } = req.body as { uri?: unknown; action?: unknown }
    if (typeof uri !== 'string' || !uri.startsWith('spotify:')) {
      res.status(400).json({ error: 'uri must be a Spotify URI (spotify:track:..., spotify:playlist:..., etc.)' })
      return
    }
    const safeAction = action === 'queue' || action === 'next' ? action : 'now'
    if (safeAction === 'next') await playSpotifyNext(speaker, uri)
    else await sonosClient.playSpotifyUri(speaker, uri, safeAction)
    emit('sonos:playback-update', { speaker })
    const queue = await sonosClient.getQueue(speaker)
    emit('sonos:queue-update', { speaker, action: safeAction === 'queue' ? 'add' : 'playnext', queue: rewriteQueueArt(queue) })
    res.json({ speaker, uri, action: safeAction })
  } catch (err) {
    sendSonosError(res, err)
  }
})

// PUT /sonos/play-uri/:speaker — play a URI or content directory container
// Accepts: { uri: string }
// For direct track URIs (x-file-cifs://...): uses setAVTransportURI + play
// For content directory IDs (A:ALBUM:..., A:ALBUMARTIST/...): fetches tracks,
// clears queue, adds all tracks in order, then plays from the start
router.put('/play-uri/:speaker', async (req: Request, res: Response) => {
  try {
    const speaker = Array.isArray(req.params.speaker) ? req.params.speaker[0] : req.params.speaker
    const { uri } = req.body as { uri?: unknown }
    if (typeof uri !== 'string' || !uri) {
      res.status(400).json({ error: 'uri is required and must be a non-empty string' })
      return
    }

    const isContainer = uri.startsWith('A:') || uri.startsWith('S:') || uri.startsWith('SQ:')
    console.log(`[sonos] play-uri: speaker=${speaker}, uri=${uri}, isContainer=${isContainer}`)

    // Content directory container (album/playlist) — queue all tracks then play
    if (isContainer) {
      const tracks = await sonosClient.getGenreAlbumTracks(uri)
      console.log(`[sonos] play-uri: fetched ${tracks.length} tracks for container`)
      if (tracks.length === 0) {
        res.status(404).json({ error: 'No tracks found in this container' })
        return
      }
      // Direct UPnP SOAP calls send URIs with accents and spaces as they
      // are. The SpeakerRegistry
      // gives us a fresh IP and UUID, with auto-recovery on DHCP rotation.
      await sonosClient.clearQueue(speaker)
      let queued = 0
      await withSpeakerByRoom(speaker, async ({ ip, uuid }) => {
        for (const track of tracks) {
          try {
            await sonosClient.addToQueueSOAP(ip, track.uri)
            queued++
          } catch (err) {
            console.error(`[sonos] play-uri: SOAP addToQueue failed for "${track.title}": ${err instanceof Error ? err.message : err}`)
          }
        }
        if (queued === 0) return
        // Switch transport to the queue and start from track 1
        await sonosClient.playQueueFromStart(ip, uuid)
      })
      if (queued === 0) {
        res.status(424).json({ error: 'Could not add any tracks to queue' })
        return
      }
      emit('sonos:playback-update', { speaker })
      const queue = await sonosClient.getQueue(speaker)
      emit('sonos:queue-update', { speaker, action: 'replace', queue: rewriteQueueArt(queue) })
      console.log(`[sonos] play-uri: queued ${queued}/${tracks.length} tracks, playing from track 1`)
      res.json({ speaker, uri, tracksQueued: queued })
    } else {
      // Direct track URI — set transport and play
      await sonosClient.setAVTransportURI(speaker, uri)
      await sonosClient.play(speaker)
      emit('sonos:playback-update', { speaker })
      res.json({ speaker, uri })
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error(`[sonos] play-uri failed: ${msg}`)
    res.status(424).json({ error: IS_PRODUCTION ? 'Sonos API unavailable' : msg })
  }
})

// ── NAS Artist Country Enrichment ────────────────────────────────────────────

// POST /library/enrich-artists — kick off background enrichment for NAS artists
router.post('/library/enrich-artists', async (_req: Request, res: Response) => {
  const progress = musicBrainzClient.getNasProgress()
  if (progress.status === 'running') {
    res.json({ ...progress, status: 'already_running' })
    return
  }

  try {
    const artists = sonosClient.getLibraryArtists()
    const names = artists.map(a => a.name).filter(n => n.length > 0)

    if (names.length === 0) {
      res.json({ status: 'no_artists', total: 0 })
      return
    }

    // Run enrichment in background
    musicBrainzClient.enrichNasArtists(names).catch(err => {
      console.error('[Enrichment] NAS enrichment error:', err instanceof Error ? err.message : String(err))
    })

    res.json({ status: 'started', total: names.length })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /library/enrichment-status — check NAS enrichment progress
router.get('/library/enrichment-status', (_req: Request, res: Response) => {
  res.json(musicBrainzClient.getNasProgress())
})

// POST /library/enrich-artists/cancel — cancel NAS enrichment
router.post('/library/enrich-artists/cancel', (_req: Request, res: Response) => {
  musicBrainzClient.cancel()
  res.json({ ok: true })
})

// GET /library/artist-countries — get country data for NAS artists (by name)
router.get('/library/artist-countries', (_req: Request, res: Response) => {
  try {
    // Return all entries: NAS-keyed (nas:) and Spotify-keyed (matching by name)
    const rows = db.prepare('SELECT * FROM artist_countries ORDER BY artist_name COLLATE NOCASE').all() as ArtistCountryRow[]
    res.json({ items: rows, total: rows.length })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /library/albums/enriched — NAS albums with country data joined
router.get('/library/albums/enriched', async (_req: Request, res: Response) => {
  try {
    const albums = await sonosClient.browseAlbumsWithArt()

    // Build a name → country lookup from artist_countries table
    const allCountries = db.prepare('SELECT * FROM artist_countries').all() as ArtistCountryRow[]
    const countryByName = new Map<string, ArtistCountryRow>()
    for (const row of allCountries) {
      // Index by lowercased name for case-insensitive matching
      const key = row.artist_name.toLowerCase()
      if (!countryByName.has(key)) countryByName.set(key, row)
    }

    const enriched = albums.map(album => {
      const artistKey = album.artist.toLowerCase()
      const country = countryByName.get(artistKey)
      return {
        ...album,
        albumArtUri: rewriteAlbumArtUri(album.albumArtUri) ?? '',
        artist_country: country ? {
          country_code: country.country_code,
          country_name: country.country_name,
          sub_region: country.sub_region,
          confidence: country.confidence,
          image_url: country.image_url ?? null,
        } : null,
      }
    })

    const withCountry = enriched.filter(a => a.artist_country?.country_code)
    res.json({
      items: enriched,
      total: enriched.length,
      cached_artists: withCountry.length,
      uncached_artists: enriched.length - withCountry.length,
    })
    triggerNasAutoBackfill()
  } catch (err) {
    sendSonosError(res, err)
  }
})

// GET /library/artists/enriched — NAS artists with country data joined
router.get('/library/artists/enriched', (_req: Request, res: Response) => {
  try {
    const artists = sonosClient.getLibraryArtists()

    // Build name → country lookup
    const allCountries = db.prepare('SELECT * FROM artist_countries').all() as ArtistCountryRow[]
    const countryByName = new Map<string, ArtistCountryRow>()
    for (const row of allCountries) {
      const key = row.artist_name.toLowerCase()
      if (!countryByName.has(key)) countryByName.set(key, row)
    }

    const enriched = artists.map(artist => {
      const country = countryByName.get(artist.name.toLowerCase())
      return {
        ...artist,
        country_code: country?.country_code ?? null,
        country_name: country?.country_name ?? null,
        sub_region: country?.sub_region ?? null,
        confidence: country?.confidence ?? null,
        image_url: country?.image_url ?? null,
      }
    })

    res.json({ items: enriched, total: enriched.length })
    triggerNasAutoBackfill()
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

export default router
