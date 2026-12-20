import { Router, Request, Response } from 'express'
import { z } from 'zod'
import { getAll, getOne, run, db } from '../db/index.js'
import { FAIRY_QUEEN } from '../lib/constants.js'
import { logUserAction } from '../lib/user-action-logger.js'
import { log } from '../lib/logger.js'

const IS_PRODUCTION = process.env.NODE_ENV === 'production'
import { notificationService } from '../lib/notification-service.js'
import { getCurrentWeather } from '../lib/weather-client.js'
import { getSunTimes, getCurrentSunPhase } from '../lib/sun-tracker.js'
import { timerManager } from '../lib/timer-manager.js'
import { sunModeScheduler } from '../lib/sun-mode-scheduler.js'
import { lifxClient } from '../lib/lifx-client.js'
import { hubitatClient } from '../lib/hubitat-client.js'
import { kasaClient } from '../lib/kasa-client.js'
import { twinklyClient } from '../lib/twinkly-client.js'
import { fairyDevices, findFairyDeviceById } from '../lib/fairy-devices.js'
import { mtaClient } from '../lib/mta-client.js'
import { MTA_STOPS, searchStops } from '../lib/mta-stops.js'
import { mtaIndicator } from '../lib/mta-indicator.js'
import { weatherIndicator, WEATHER_COLORS } from '../lib/weather-indicator.js'
import { sonosManager } from '../lib/sonos-manager.js'
import { motionHandler } from '../lib/motion-handler.js'
import { emit } from '../lib/socket.js'
import { deviceHealthService } from '../lib/device-health-service.js'
import { activateScene, deactivateScene } from '../lib/scene-executor.js'
import { narrate } from '../lib/activity-narrator.js'

const router = Router()

// Lazy-load time-trigger-scheduler once it exists
import { timeTriggerScheduler } from '../lib/time-trigger-scheduler.js'

interface CurrentStateRow {
  key: string
  value: string
  updated_at: string
}

interface LogRow {
  id: number
  parent_id: number | null
  seq: number
  message: string
  debug: string | null
  category: string | null
  user_id: string | null
  user_name: string | null
  created_at: string
}

const modeSchema = z.object({
  mode: z.string().min(1),
})

// GET /current — get current mode and all available modes
router.get('/current', (_req: Request, res: Response) => {
  try {
    const modeRow = getOne<CurrentStateRow>(
      "SELECT * FROM current_state WHERE key = 'mode'",
    )
    const allModes = getAllModeNames()

    res.json({
      mode: modeRow?.value ?? 'Evening',
      all_modes: allModes,
      mode_icons: getAllModeIcons(),
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /preferences — get user preferences
router.get('/preferences', (_req: Request, res: Response) => {
  try {
    const rows = getAll<CurrentStateRow>(
      "SELECT * FROM current_state WHERE key LIKE 'pref_%'",
    )
    const prefs: Record<string, string> = {}
    for (const row of rows) {
      prefs[row.key.replace('pref_', '')] = row.value
    }
    res.json(prefs)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// PUT /preferences — set a user preference
router.put('/preferences', (req: Request, res: Response) => {
  try {
    const ALLOWED_PREF_KEYS = [
      'energy_rate', 'currency_symbol', 'night_wake_mode',
      'night_exclude_rooms', 'guest_night_exclude_rooms',
      'mta_stops', 'mta_max_wait', 'mta_indicator',
      'weather_indicator', 'weather_custom_colors',
      'sonos_follow_me', 'sonos_default_favourite', 'temp_unit',
      'homepage_section_order',
    ] as const

    const { key, value } = req.body
    if (!key || value === undefined) {
      res.status(400).json({ error: 'key and value required' })
      return
    }
    if (!ALLOWED_PREF_KEYS.includes(key)) {
      res.status(400).json({ error: `Invalid preference key: ${key}. Allowed: ${ALLOWED_PREF_KEYS.join(', ')}` })
      return
    }
    const strValue = String(value)
    if (strValue.length > 10000) {
      res.status(400).json({ error: 'Value too large (max 10000 characters)' })
      return
    }
    run(
      `INSERT INTO current_state (key, value, updated_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [`pref_${key}`, strValue],
    )
    res.json({ key, value })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// PUT /mode — update current mode
router.put('/mode', (req: Request, res: Response) => {
  try {
    const body = modeSchema.parse(req.body)
    const user = (req as any).user ?? FAIRY_QUEEN
    run(
      `INSERT INTO current_state (key, value, updated_at)
       VALUES ('mode', ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [body.mode],
    )

    // Check if this triggers wake unlock
    const wakeModeRow = getOne<CurrentStateRow>(
      "SELECT value FROM current_state WHERE key = 'pref_night_wake_mode'",
    )
    const wakeMode = wakeModeRow?.value || 'Morning'
    if (body.mode === wakeMode && motionHandler.getLockedRooms().length > 0) {
      motionHandler.unlockAllRooms()
      log(`Wake mode reached (${body.mode}) — all rooms unlocked`, 'system')
    }

    log(`${user.name} changed mode to ${body.mode}`, 'system', user)
    logUserAction(user.id, user.name, 'activate', 'mode', body.mode)
    emit('mode:change', { mode: body.mode })
    sonosManager.onModeChange(body.mode).catch(() => {})
    res.json({ mode: body.mode })
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.issues })
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /health — health check
router.get('/health', (_req: Request, res: Response) => {
  try {
    // Quick DB check
    const dbOk = (() => {
      try {
        db.prepare('SELECT 1').get()
        return true
      } catch {
        return false
      }
    })()

    res.json({
      status: 'ok',
      uptime: process.uptime(),
      db: dbOk ? 'connected' : 'error',
      timestamp: new Date().toISOString(),
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /logs — get recent logs with pagination and optional category filter
router.get('/logs', (req: Request, res: Response) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 100)
    const offset = Math.max(Number(req.query.offset) || 0, 0)
    const category = req.query.category as string | undefined

    let rows: LogRow[]
    if (category) {
      rows = getAll<LogRow>(
        'SELECT * FROM logs WHERE category = ? ORDER BY created_at DESC LIMIT ? OFFSET ?',
        [category, limit, offset],
      )
    } else {
      rows = getAll<LogRow>(
        'SELECT * FROM logs ORDER BY created_at DESC LIMIT ? OFFSET ?',
        [limit, offset],
      )
    }
    res.json(rows)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /activity — grouped activity feed with Fairy Queen narratives
router.get('/activity', (req: Request, res: Response) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 50)
    const before = req.query.before ? Number(req.query.before) : undefined
    const category = req.query.category as string | undefined
    const room = req.query.room as string | undefined

    // Build WHERE clause for parent logs (parent_id IS NULL)
    // The activity feed only shows events that are meaningful to users.
    // Everything else belongs in Raw Logs.
    const conditions: string[] = [
      'parent_id IS NULL',
      // Exclude raw sensor telemetry and internal system chatter
      "category NOT IN ('hubitat', 'sonos', 'kasa', 'lifx')",
      // Exclude standalone motion events (no scene change)
      "NOT (category = 'motion' AND message LIKE 'Motion active in %' AND message NOT LIKE '%→%')",
      "NOT (category = 'motion' AND message LIKE 'Motion inactive in %')",
      "NOT (message LIKE 'Cancelled timer for %')",
      // Exclude orphaned device-level messages (children that have no parent_id set from before this feature)
      "NOT (message LIKE 'Batch set %')",
      "NOT (message LIKE 'Batch turned off %')",
      "NOT (message LIKE 'Turned off %')",
      "NOT (message LIKE 'Skipping deactivated %')",
      "NOT (message LIKE 'Hubitat device %')",
      "NOT (message LIKE 'Kasa device %')",
      "NOT (message LIKE 'Twinkly %')",
      "NOT (message LIKE 'Fairy device %')",
      "NOT (message LIKE 'LIFX effect %')",
      "NOT (message LIKE 'Stopped effects %')",
      "NOT (message LIKE 'Error in batch %')",
      "NOT (message LIKE 'Mode updated to:%')",
      "NOT (message LIKE 'Scene timer:%')",
      "NOT (message LIKE 'Chained scene %')",
      "NOT (message LIKE 'Room locked:%')",
      "NOT (message LIKE 'Restored %room locks%')",
      "NOT (message LIKE 'Sun mode schedule:%')",
      "NOT (message LIKE 'Time trigger schedule:%')",
      "NOT (message LIKE 'Retry %')",
      "NOT (message LIKE 'All failed %')",
      "NOT (message LIKE 'Skipping retry %')",
      "NOT (message LIKE '% light(s) failed in batch%')",
      // Exclude MTA indicator internal updates (only keep trigger start/stop)
      "NOT (message LIKE 'Light updated:%')",
      "NOT (message LIKE 'Indicator light turned off')",
      "NOT (message LIKE 'Indicator started:%')",
      // Exclude duplicate scene logs that will be children of motion/timer parents going forward
      // (for old logs without parent_id, the scene activation/deactivation shows alongside the motion log)
      "NOT (category = 'scene' AND message LIKE 'Fairy Queen activated %' AND message LIKE '%(auto)%')",
      "NOT (category = 'scene' AND message LIKE 'Fairy Queen deactivated %')",
    ]
    const params: unknown[] = []

    if (before) {
      conditions.push('id < ?')
      params.push(before)
    }
    if (category) {
      // If user explicitly requests a filtered category, override the exclusion
      conditions.length = 1 // keep only parent_id IS NULL
      conditions.push('category = ?')
      params.length = 0
      params.push(category)
    }

    const whereClause = conditions.join(' AND ')
    const parents = getAll<LogRow>(
      `SELECT * FROM logs WHERE ${whereClause} ORDER BY created_at DESC LIMIT ?`,
      [...params, limit],
    )

    if (parents.length === 0) {
      res.json([])
      return
    }

    // Batch-fetch all children for these parents
    const parentIds = parents.map(p => p.id)
    const placeholders = parentIds.map(() => '?').join(',')
    const children = getAll<LogRow>(
      `SELECT * FROM logs WHERE parent_id IN (${placeholders}) ORDER BY id ASC`,
      parentIds,
    )

    // Group children by parent_id
    const childrenByParent = new Map<number, LogRow[]>()
    for (const child of children) {
      const list = childrenByParent.get(child.parent_id!) || []
      list.push(child)
      childrenByParent.set(child.parent_id!, list)
    }

    // Build activity items
    const activities = parents.map(parent => {
      const parentChildren = childrenByParent.get(parent.id) || []
      const narrative = narrate(parent, parentChildren)

      return {
        id: parent.id,
        message: narrative.message,
        type: narrative.type,
        room: narrative.room,
        user: parent.user_name,
        isFairyQueen: narrative.isFairyQueen,
        timestamp: parent.created_at,
        category: parent.category,
        childCount: parentChildren.length,
        children: parentChildren,
      }
    })

    // Deduplicate consecutive identical messages (e.g. repeated weather updates)
    const deduped: typeof activities = []
    for (const activity of activities) {
      const prev = deduped[deduped.length - 1]
      if (prev && prev.message === activity.message) continue
      deduped.push(activity)
    }

    // Optional room filter (applied after narration since room is extracted from messages)
    const filtered = room
      ? deduped.filter(a => a.room?.toLowerCase() === room.toLowerCase())
      : deduped

    res.json(filtered)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /weather — current weather from OpenWeather. When the user opens the
// home page they need a current reading, so we ask for weather no older than
// 5 minutes here regardless of the user's background "Check every" setting.
// (Background timers — indicator, history collector — leave the argument
// unset and inherit the user's dial.)
const WEATHER_UI_MAX_AGE_MS = 5 * 60 * 1000
router.get('/weather', async (_req: Request, res: Response) => {
  try {
    const weather = await getCurrentWeather(WEATHER_UI_MAX_AGE_MS)
    res.json(weather)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /sun — sun times from suncalc
router.get('/sun', (_req: Request, res: Response) => {
  try {
    const times = getSunTimes()
    const phase = getCurrentSunPhase()
    res.json({ ...times, phase })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /sun-schedule — today's automatic mode transition schedule
router.get('/sun-schedule', (_req: Request, res: Response) => {
  try {
    const schedule = sunModeScheduler.getSchedule()
    res.json(schedule)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /timers — active scene timers
router.get('/timers', (_req: Request, res: Response) => {
  try {
    res.json(timerManager.getStatus())
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// POST /timers/cancel/:id — cancel a timer
router.post('/timers/cancel/:id', (req: Request, res: Response) => {
  try {
    const cancelled = timerManager.cancelTimer(String(req.params.id))
    if (!cancelled) {
      res.status(404).json({ error: 'Timer not found' })
      return
    }
    res.json({ success: true })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// POST /timers/cancel-all — cancel all timers
router.post('/timers/cancel-all', (_req: Request, res: Response) => {
  try {
    timerManager.cancelAll()
    res.json({ success: true })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

interface ModeTriggerRow {
  id: number
  mode_name: string
  trigger_type: 'sun' | 'time'
  sun_event: string | null
  trigger_time: string | null
  trigger_days: string | null
  priority: number
  enabled: number
}

const modeRenameSchema = z.object({
  name: z.string().min(1).max(50).optional(),
  icon: z.string().nullable().optional(),
})

const triggerSchema = z.object({
  type: z.enum(['sun', 'time']),
  sunEvent: z.string().optional(),
  time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  days: z.array(z.number().min(0).max(6)).min(1, 'At least one day is required').optional(),
  priority: z.number().optional(),
  enabled: z.boolean().optional(),
})

function upsertState(key: string, value: string): void {
  run(
    `INSERT INTO current_state (key, value, updated_at)
     VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [key, value],
  )
}

function getAllModeNames(): string[] {
  return getAll<{ name: string }>('SELECT name FROM modes ORDER BY display_order').map(m => m.name)
}

function getAllModeIcons(): Record<string, string | null> {
  const rows = getAll<{ name: string; icon: string | null }>('SELECT name, icon FROM modes ORDER BY display_order')
  const map: Record<string, string | null> = {}
  for (const row of rows) map[row.name] = row.icon
  return map
}

function parseTrigger(row: ModeTriggerRow) {
  return {
    id: row.id,
    type: row.trigger_type,
    ...(row.sun_event ? { sunEvent: row.sun_event } : {}),
    ...(row.trigger_time ? { time: row.trigger_time } : {}),
    days: (() => {
      try { return row.trigger_days ? JSON.parse(row.trigger_days) : undefined } catch { return undefined }
    })(),
    priority: row.priority,
    enabled: row.enabled === 1,
  }
}

// GET /modes — get all modes with their triggers
router.get('/modes', (_req: Request, res: Response) => {
  try {
    const modeRows = getAll<{ name: string; icon: string | null; created_by: string; updated_by: string }>(
      'SELECT name, icon, created_by, updated_by FROM modes ORDER BY display_order',
    )
    const sleepRow = getOne<CurrentStateRow>(
      "SELECT value FROM current_state WHERE key = 'sleep_mode_name'",
    )
    const sleepModeName = sleepRow?.value ?? null

    const triggers = getAll<ModeTriggerRow>('SELECT * FROM mode_triggers ORDER BY priority DESC')
    const triggersByMode: Record<string, ModeTriggerRow[]> = {}
    for (const t of triggers) {
      if (!triggersByMode[t.mode_name]) triggersByMode[t.mode_name] = []
      triggersByMode[t.mode_name].push(t)
    }

    // Collect unique user IDs for batch name lookup
    const userIds = new Set<string>()
    for (const row of modeRows) {
      if (row.created_by && row.created_by !== 'fairy-queen') userIds.add(row.created_by)
      if (row.updated_by && row.updated_by !== 'fairy-queen') userIds.add(row.updated_by)
    }
    const userNameMap = new Map<string, string>([[FAIRY_QUEEN.id, FAIRY_QUEEN.name]])
    if (userIds.size > 0) {
      const placeholders = [...userIds].map(() => '?').join(',')
      const users = getAll<{ id: string; name: string }>(
        `SELECT id, name FROM user WHERE id IN (${placeholders})`,
        [...userIds],
      )
      for (const u of users) userNameMap.set(u.id, u.name)
    }

    const result = modeRows.map(({ name, icon, created_by, updated_by }) => ({
      name,
      icon: icon ?? null,
      triggers: (triggersByMode[name] ?? []).map(parseTrigger),
      isSleepMode: name === sleepModeName,
      created_by: created_by ?? FAIRY_QUEEN.id,
      updated_by: updated_by ?? FAIRY_QUEEN.id,
      created_by_name: userNameMap.get(created_by ?? FAIRY_QUEEN.id) ?? FAIRY_QUEEN.name,
      updated_by_name: userNameMap.get(updated_by ?? FAIRY_QUEEN.id) ?? FAIRY_QUEEN.name,
    }))

    res.json(result)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

const modeCreateSchema = modeSchema.extend({
  icon: z.string().nullable().optional(),
})

// POST /modes — add a mode
router.post('/modes', (req: Request, res: Response) => {
  try {
    const body = modeCreateSchema.parse(req.body)
    const allModes = getAllModeNames()

    if (allModes.includes(body.mode)) {
      res.status(409).json({ error: 'Mode already exists' })
      return
    }

    const user = (req as any).user ?? FAIRY_QUEEN
    const maxOrder = getOne<{ m: number | null }>('SELECT MAX(display_order) as m FROM modes')
    run(
      'INSERT INTO modes (name, display_order, icon, created_by, updated_by) VALUES (?, ?, ?, ?, ?)',
      [body.mode, (maxOrder?.m ?? 0) + 1, body.icon ?? null, user.id, user.id],
    )
    logUserAction(user.id, user.name, 'create', 'mode', body.mode)
    res.json(getAllModeNames())
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.issues })
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// PUT /modes/reorder — reorder modes by providing an array of mode names in desired order
router.put('/modes/reorder', (req: Request, res: Response) => {
  try {
    const body = z.object({ modes: z.array(z.string().min(1)) }).parse(req.body)

    const reorderTransaction = db.transaction(() => {
      const updateOrder = db.prepare('UPDATE modes SET display_order = ? WHERE name = ?')
      for (let i = 0; i < body.modes.length; i++) {
        const result = updateOrder.run(i, body.modes[i])
        if (result.changes === 0) {
          throw new Error(`Mode not found: ${body.modes[i]}`)
        }
      }
    })

    reorderTransaction()

    res.json({ modes: getAllModeNames() })
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.issues })
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.startsWith('Mode not found:')) {
      res.status(404).json({ error: msg })
      return
    }
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// PUT /modes/:mode — rename a mode and/or update its icon
router.put('/modes/:mode', (req: Request, res: Response) => {
  try {
    const oldName = decodeURIComponent(String(req.params.mode))
    const body = modeRenameSchema.parse(req.body)
    const newName = body.name

    const modeExists = getOne<{ name: string }>('SELECT name FROM modes WHERE name = ?', [oldName])
    if (!modeExists) {
      res.status(404).json({ error: 'Mode not found' })
      return
    }

    const user = (req as any).user ?? FAIRY_QUEEN

    // Update icon if provided (can be done without a rename)
    if (body.icon !== undefined) {
      run('UPDATE modes SET icon = ?, updated_by = ? WHERE name = ?', [body.icon, user.id, oldName])
    }

    // Perform rename if a new name was provided
    let updatedScenes = 0
    const effectiveName = newName ?? oldName

    if (newName !== undefined) {
      if (oldName === newName) {
        res.status(400).json({ error: 'New name is the same as current name' })
        return
      }

      const newNameExists = getOne<{ name: string }>('SELECT name FROM modes WHERE name = ?', [newName])
      if (newNameExists) {
        res.status(409).json({ error: 'A mode with that name already exists' })
        return
      }

      // Count scenes that will be affected (for response metadata)
      const affectedSceneCount = getOne<{ cnt: number }>(
        'SELECT COUNT(DISTINCT scene_name) as cnt FROM scene_modes WHERE mode_name = ?',
        [oldName],
      )
      updatedScenes = affectedSceneCount?.cnt ?? 0

      const renameTransaction = db.transaction(() => {
        // 1. Rename in modes table — CASCADE propagates to mode_triggers and scene_modes
        run('UPDATE modes SET name = ?, updated_by = ? WHERE name = ?', [newName, user.id, oldName])

        // 2. If current mode matches old name, update it
        const currentModeRow = getOne<CurrentStateRow>(
          "SELECT value FROM current_state WHERE key = 'mode'",
        )
        if (currentModeRow?.value === oldName) {
          upsertState('mode', newName)
        }

        // 3. If pref_night_wake_mode matches, update it
        const wakeModeRow = getOne<CurrentStateRow>(
          "SELECT value FROM current_state WHERE key = 'pref_night_wake_mode'",
        )
        if (wakeModeRow?.value === oldName) {
          upsertState('pref_night_wake_mode', newName)
        }

        // 4. If sleep_mode_name matches, update it
        const sleepModeRow = getOne<CurrentStateRow>(
          "SELECT value FROM current_state WHERE key = 'sleep_mode_name'",
        )
        if (sleepModeRow?.value === oldName) {
          upsertState('sleep_mode_name', newName)
        }
      })

      renameTransaction()
    }

    logUserAction(user.id, user.name, 'update', 'mode', effectiveName)
    res.json({ name: effectiveName, updatedScenes })
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.issues })
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// DELETE /modes/:mode — remove a mode with cascade
router.delete('/modes/:mode', (req: Request, res: Response) => {
  try {
    const modeName = decodeURIComponent(String(req.params.mode))

    const modeExists = getOne<{ name: string }>('SELECT name FROM modes WHERE name = ?', [modeName])
    if (!modeExists) {
      res.status(404).json({ error: 'Mode not found' })
      return
    }

    const user = (req as any).user ?? FAIRY_QUEEN

    // Count affected scenes BEFORE delete for the response
    const affectedSceneCount = getOne<{ cnt: number }>(
      'SELECT COUNT(DISTINCT scene_name) as cnt FROM scene_modes WHERE mode_name = ?',
      [modeName],
    )
    const affectedScenes = affectedSceneCount?.cnt ?? 0

    logUserAction(user.id, user.name, 'delete', 'mode', modeName)

    const deleteTransaction = db.transaction(() => {
      // 1. Delete from modes table — CASCADE propagates to mode_triggers and scene_modes
      run('DELETE FROM modes WHERE name = ?', [modeName])

      // 2. If current mode is the deleted one, switch to first remaining (or '')
      const currentModeRow = getOne<CurrentStateRow>(
        "SELECT value FROM current_state WHERE key = 'mode'",
      )
      if (currentModeRow?.value === modeName) {
        const firstRemaining = getOne<{ name: string }>('SELECT name FROM modes ORDER BY display_order LIMIT 1')
        upsertState('mode', firstRemaining?.name ?? '')
      }

      // 3. If pref_night_wake_mode matches, clear it
      const wakeModeRow = getOne<CurrentStateRow>(
        "SELECT value FROM current_state WHERE key = 'pref_night_wake_mode'",
      )
      if (wakeModeRow?.value === modeName) {
        run("DELETE FROM current_state WHERE key = 'pref_night_wake_mode'")
      }

      // 4. If sleep_mode_name matches, clear it
      const sleepModeRow = getOne<CurrentStateRow>(
        "SELECT value FROM current_state WHERE key = 'sleep_mode_name'",
      )
      if (sleepModeRow?.value === modeName) {
        run("DELETE FROM current_state WHERE key = 'sleep_mode_name'")
      }
    })

    deleteTransaction()

    res.json({ modes: getAllModeNames(), affectedScenes })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /modes/:mode/dependencies — what depends on this mode
router.get('/modes/:mode/dependencies', (req: Request, res: Response) => {
  try {
    const modeName = decodeURIComponent(String(req.params.mode))

    const modeExists = getOne<{ name: string }>('SELECT name FROM modes WHERE name = ?', [modeName])
    if (!modeExists) {
      res.status(404).json({ error: 'Mode not found' })
      return
    }

    // Find scenes that reference this mode via the junction table
    const matchingScenes = getAll<{ name: string; icon: string }>(
      `SELECT DISTINCT s.name, s.icon FROM scenes s
       JOIN scene_modes sm ON s.name = sm.scene_name
       WHERE sm.mode_name = ?`,
      [modeName],
    )

    const currentModeRow = getOne<CurrentStateRow>(
      "SELECT value FROM current_state WHERE key = 'mode'",
    )
    const wakeModeRow = getOne<CurrentStateRow>(
      "SELECT value FROM current_state WHERE key = 'pref_night_wake_mode'",
    )
    const sleepModeRow = getOne<CurrentStateRow>(
      "SELECT value FROM current_state WHERE key = 'sleep_mode_name'",
    )

    const triggerCountRow = db.prepare(
      'SELECT COUNT(*) as cnt FROM mode_triggers WHERE mode_name = ?'
    ).get(modeName) as { cnt: number }

    res.json({
      scenes: matchingScenes,
      isCurrentMode: currentModeRow?.value === modeName,
      isWakeMode: wakeModeRow?.value === modeName,
      isSleepMode: sleepModeRow?.value === modeName,
      triggerCount: triggerCountRow.cnt,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// POST /modes/:mode/triggers — add a trigger to a mode
router.post('/modes/:mode/triggers', (req: Request, res: Response) => {
  try {
    const modeName = decodeURIComponent(String(req.params.mode))

    const modeExists = getOne<{ name: string }>('SELECT name FROM modes WHERE name = ?', [modeName])
    if (!modeExists) {
      res.status(404).json({ error: 'Mode not found' })
      return
    }

    const body = triggerSchema.parse(req.body)

    if (body.type === 'sun' && !body.sunEvent) {
      res.status(400).json({ error: 'sunEvent is required for sun triggers' })
      return
    }
    if (body.type === 'time' && !body.time) {
      res.status(400).json({ error: 'time is required for time triggers' })
      return
    }

    // For sun triggers, ensure the sun event isn't already claimed by another mode
    if (body.type === 'sun' && body.sunEvent) {
      const existing = getOne<ModeTriggerRow>(
        'SELECT * FROM mode_triggers WHERE trigger_type = ? AND sun_event = ?',
        ['sun', body.sunEvent],
      )
      if (existing && existing.mode_name !== modeName) {
        res.status(409).json({
          error: `Sun event "${body.sunEvent}" is already assigned to mode "${existing.mode_name}"`,
          conflictingMode: existing.mode_name,
        })
        return
      }
    }

    const priority = body.priority ?? 0
    const daysJson = body.days ? JSON.stringify(body.days) : null

    const insertResult = run(
      `INSERT INTO mode_triggers (mode_name, trigger_type, sun_event, trigger_time, trigger_days, priority)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [modeName, body.type, body.sunEvent ?? null, body.time ?? null, daysJson, priority],
    )

    const created = getOne<ModeTriggerRow>(
      'SELECT * FROM mode_triggers WHERE id = ?',
      [insertResult.lastInsertRowid],
    )

    // Refresh schedulers
    sunModeScheduler.refreshFromDb()
    timeTriggerScheduler.refreshFromDb()

    res.status(201).json(created ? parseTrigger(created) : { id: insertResult.lastInsertRowid })
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.issues })
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// PUT /modes/:mode/triggers/:id — update a trigger
router.put('/modes/:mode/triggers/:id', (req: Request, res: Response) => {
  try {
    const modeName = decodeURIComponent(String(req.params.mode))
    const triggerId = Number(req.params.id)

    const existing = getOne<ModeTriggerRow>(
      'SELECT * FROM mode_triggers WHERE id = ? AND mode_name = ?',
      [triggerId, modeName],
    )
    if (!existing) {
      res.status(404).json({ error: 'Trigger not found' })
      return
    }

    const body = triggerSchema.partial().parse(req.body)

    const updatedType = body.type ?? existing.trigger_type
    const updatedSunEvent = body.sunEvent !== undefined ? body.sunEvent : existing.sun_event
    const updatedTime = body.time !== undefined ? body.time : existing.trigger_time
    const updatedDays = body.days !== undefined ? JSON.stringify(body.days) : existing.trigger_days
    const updatedPriority = body.priority !== undefined ? body.priority : existing.priority
    const updatedEnabled = body.enabled !== undefined ? (body.enabled ? 1 : 0) : existing.enabled

    // Validate sun event uniqueness if changing sun_event
    if (updatedType === 'sun' && updatedSunEvent && updatedSunEvent !== existing.sun_event) {
      const conflict = getOne<ModeTriggerRow>(
        'SELECT * FROM mode_triggers WHERE trigger_type = ? AND sun_event = ? AND id != ?',
        ['sun', updatedSunEvent, triggerId],
      )
      if (conflict) {
        res.status(409).json({
          error: `Sun event "${updatedSunEvent}" is already assigned to mode "${conflict.mode_name}"`,
          conflictingMode: conflict.mode_name,
        })
        return
      }
    }

    run(
      `UPDATE mode_triggers
       SET trigger_type = ?, sun_event = ?, trigger_time = ?, trigger_days = ?, priority = ?, enabled = ?
       WHERE id = ?`,
      [updatedType, updatedSunEvent ?? null, updatedTime ?? null, updatedDays ?? null, updatedPriority, updatedEnabled, triggerId],
    )

    const updated = getOne<ModeTriggerRow>('SELECT * FROM mode_triggers WHERE id = ?', [triggerId])

    // Refresh schedulers
    sunModeScheduler.refreshFromDb()
    timeTriggerScheduler.refreshFromDb()

    res.json(updated ? parseTrigger(updated) : { id: triggerId })
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.issues })
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// DELETE /modes/:mode/triggers/:id — remove a trigger
router.delete('/modes/:mode/triggers/:id', (req: Request, res: Response) => {
  try {
    const modeName = decodeURIComponent(String(req.params.mode))
    const triggerId = Number(req.params.id)

    const existing = getOne<ModeTriggerRow>(
      'SELECT * FROM mode_triggers WHERE id = ? AND mode_name = ?',
      [triggerId, modeName],
    )
    if (!existing) {
      res.status(404).json({ error: 'Trigger not found' })
      return
    }

    run('DELETE FROM mode_triggers WHERE id = ?', [triggerId])

    // Refresh schedulers
    sunModeScheduler.refreshFromDb()
    timeTriggerScheduler.refreshFromDb()

    res.json({ success: true })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /battery — get battery status for all battery-powered devices
router.get('/battery', (_req: Request, res: Response) => {
  try {
    interface BatteryDeviceRow {
      id: number
      label: string
      device_type: string
      battery: string | null
      updated_at: string
    }
    const devices = getAll<BatteryDeviceRow>(
      'SELECT id, label, device_type, json_extract(attributes, \'$.battery\') as battery, updated_at FROM hub_devices WHERE json_extract(attributes, \'$.battery\') IS NOT NULL',
    )
    const result = devices
      .map((d) => {
        const level = d.battery !== null ? Number(d.battery) : null
        let status: 'ok' | 'low' | 'critical' = 'ok'
        if (level !== null && level < 5) status = 'critical'
        else if (level !== null && level < 15) status = 'low'
        return {
          id: d.id,
          label: d.label,
          device_type: d.device_type,
          battery: level,
          status,
          updated_at: d.updated_at,
        }
      })
      .sort((a, b) => (a.battery ?? 100) - (b.battery ?? 100))
    res.json(result)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /mta/arrivals — get subway arrivals
router.get('/mta/arrivals', async (req: Request, res: Response) => {
  try {
    const station = (req.query.station as string) || '120'
    const direction = (req.query.direction as string) || 'both'
    const feed = (req.query.feed as string) || '123456S'
    const routesParam = req.query.routes as string | undefined
    const routes = routesParam ? routesParam.split(',') : undefined
    const arrivals = await mtaClient.getArrivals(station, direction, feed, 30, routes)
    res.json(arrivals.slice(0, Number(req.query.limit) || 10))
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /mta/status — get subway status colour (walk-time aware)
router.get('/mta/status', async (req: Request, res: Response) => {
  try {
    const station = (req.query.station as string) || '120'
    const direction = (req.query.direction as string) || 'S'
    const feed = (req.query.feed as string) || '123456S'
    const routesParam = req.query.routes as string | undefined
    const routes = routesParam ? routesParam.split(',') : undefined
    const walkTime = Number(req.query.walkTime) || 5
    const maxWait = Number(req.query.maxWait) || 6
    const result = await mtaClient.getStatus(station, direction, routes, feed, walkTime, maxWait)
    res.json(result)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /mta/stops — list available MTA stops, with optional search
router.get('/mta/stops', (req: Request, res: Response) => {
  try {
    const query = req.query.q as string | undefined
    const results = query ? searchStops(query) : MTA_STOPS
    res.json(results)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /mta/configured — get user's configured subway stops
router.get('/mta/configured', (_req: Request, res: Response) => {
  try {
    const row = getOne<CurrentStateRow>(
      "SELECT * FROM current_state WHERE key = 'pref_mta_stops'",
    )
    let stops: unknown[] = []
    try {
      stops = row?.value ? JSON.parse(row.value) : []
    } catch { stops = [] }
    res.json(stops)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /mta/combined-status — check ALL configured stops and return combined status
router.get('/mta/combined-status', async (_req: Request, res: Response) => {
  try {
    const row = getOne<CurrentStateRow>(
      "SELECT * FROM current_state WHERE key = 'pref_mta_stops'",
    )
    let configuredStops: Array<{
      stopId: string
      name: string
      direction: string
      routes: string[]
      feedGroup: string
      walkTime: number
      enabled: boolean
    }> = []
    try {
      configuredStops = row?.value ? JSON.parse(row.value) : []
    } catch { configuredStops = [] }

    // Get max wait threshold from preferences (default 6 min)
    const maxWaitRow = getOne<CurrentStateRow>(
      "SELECT * FROM current_state WHERE key = 'pref_mta_max_wait'",
    )
    const maxWaitMinutes = maxWaitRow?.value ? Number(maxWaitRow.value) : 6

    // Filter to enabled stops only
    const enabledStops = configuredStops.filter(s => s.enabled)

    if (enabledStops.length === 0) {
      res.json({
        overallStatus: 'none',
        overallMessage: 'No subway stops configured',
        stops: [],
      })
      return
    }

    // Fetch status for each configured stop in parallel
    const stopResults = await Promise.all(
      enabledStops.map(async (config) => {
        try {
          const result = await mtaClient.getStatus(
            config.stopId,
            config.direction,
            config.routes,
            config.feedGroup,
            config.walkTime,
            maxWaitMinutes,
          )
          return { config, ...result }
        } catch {
          return {
            config,
            status: 'none' as const,
            message: 'Unable to fetch data',
            nextArrival: null,
            arrivals: [],
          }
        }
      }),
    )

    // Determine overall status: best (most positive) across all stops
    // Priority: green > orange > red > none
    const statusPriority: Record<string, number> = { green: 3, orange: 2, red: 1, none: 0 }
    let bestStatus: 'green' | 'orange' | 'red' | 'none' = 'none'
    let bestMessage = 'No upcoming trains'
    for (const result of stopResults) {
      if (statusPriority[result.status] > statusPriority[bestStatus]) {
        bestStatus = result.status
        bestMessage = result.message
      }
    }

    // Generate overall message based on best status
    let overallMessage: string
    switch (bestStatus) {
      case 'green':
        overallMessage = 'Leave soon'
        break
      case 'orange':
        overallMessage = 'Leave now!'
        break
      case 'red':
        overallMessage = 'No good trains soon'
        break
      default:
        overallMessage = 'No upcoming trains'
    }

    res.json({
      overallStatus: bestStatus,
      overallMessage,
      stops: stopResults,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /mta/indicator — get indicator config
router.get('/mta/indicator', (_req: Request, res: Response) => {
  try {
    const row = getOne<CurrentStateRow>("SELECT * FROM current_state WHERE key = 'pref_mta_indicator'")
    let config = { enabled: false, lightId: '', lightLabel: '', sensorName: '', duration: 30 }
    try { config = row?.value ? JSON.parse(row.value) : config } catch { /* keep default */ }
    res.json(config)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// PUT /mta/indicator — save indicator config
router.put('/mta/indicator', (req: Request, res: Response) => {
  try {
    const config = req.body
    run(
      `INSERT INTO current_state (key, value, updated_at) VALUES ('pref_mta_indicator', ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [JSON.stringify(config)],
    )
    res.json(config)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// POST /mta/indicator/test — trigger the indicator manually (for testing)
router.post('/mta/indicator/test', async (_req: Request, res: Response) => {
  try {
    const result = await mtaIndicator.trigger()
    res.json(result)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(400).json({ error: msg })
  }
})

// GET /weather/indicator — get weather indicator config
router.get('/weather/indicator', (_req: Request, res: Response) => {
  try {
    res.json(weatherIndicator.getConfig())
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// PUT /weather/indicator — save weather indicator config
router.put('/weather/indicator', (req: Request, res: Response) => {
  try {
    const config = req.body
    run(
      `INSERT INTO current_state (key, value, updated_at) VALUES ('pref_weather_indicator', ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [JSON.stringify(config)],
    )
    // Restart the indicator with the new config
    weatherIndicator.restart()
    res.json(config)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// POST /weather/indicator/test — trigger weather indicator manually
router.post('/weather/indicator/test', async (_req: Request, res: Response) => {
  try {
    const result = await weatherIndicator.triggerOnce()
    if (!result) {
      res.status(400).json({ error: 'Weather indicator not configured or weather data unavailable' })
      return
    }
    res.json(result)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /weather/colors — return the colour mapping for the UI reference
router.get('/weather/colors', (_req: Request, res: Response) => {
  try {
    res.json(WEATHER_COLORS)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// POST /weather/preview — preview a colour on the indicator light
router.post('/weather/preview', async (req: Request, res: Response) => {
  try {
    const { color, brightness } = req.body
    if (!color) {
      res.status(400).json({ error: 'color is required' })
      return
    }
    const config = weatherIndicator.getConfig()
    if (!config.lightId) {
      res.status(400).json({ error: 'No weather indicator light configured' })
      return
    }

    await lifxClient.setState(`id:${config.lightId}`, {
      power: 'on',
      color,
      brightness: brightness ?? config.brightness,
      duration: 0.3,
    })

    // Revert after 5 seconds
    setTimeout(async () => {
      try {
        await lifxClient.setState(`id:${config.lightId}`, { power: 'off', duration: 1 })
      } catch {
        // Ignore revert errors
      }
    }, 5000)

    res.json({ success: true })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /weather/custom-colors — get user's custom colour overrides
router.get('/weather/custom-colors', (_req: Request, res: Response) => {
  try {
    const row = getOne<CurrentStateRow>("SELECT value FROM current_state WHERE key = 'pref_weather_custom_colors'")
    let customs: Record<string, { color: string; hex: string }> = {}
    try { customs = row?.value ? JSON.parse(row.value) : {} } catch { /* ignore parse errors */ }
    res.json(customs)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// PUT /weather/custom-colors — save a custom colour for a weather condition
router.put('/weather/custom-colors', (req: Request, res: Response) => {
  try {
    const { condition, color, hex } = req.body
    if (!condition || !color || !hex) {
      res.status(400).json({ error: 'condition, color, and hex are required' })
      return
    }
    const row = getOne<CurrentStateRow>("SELECT value FROM current_state WHERE key = 'pref_weather_custom_colors'")
    let customs: Record<string, { color: string; hex: string }> = {}
    try { customs = row?.value ? JSON.parse(row.value) : {} } catch { /* ignore parse errors */ }
    customs[condition] = { color, hex }
    run(
      `INSERT INTO current_state (key, value, updated_at) VALUES ('pref_weather_custom_colors', ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [JSON.stringify(customs)],
    )
    res.json(customs)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// DELETE /weather/custom-colors — reset all custom colours to defaults
router.delete('/weather/custom-colors', (_req: Request, res: Response) => {
  try {
    run("DELETE FROM current_state WHERE key = 'pref_weather_custom_colors'")
    res.json({ success: true })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /backup — download database as JSON export
router.get('/backup', (_req: Request, res: Response) => {
  try {
    const rooms = getAll('SELECT * FROM rooms')
    const scenes = getAll('SELECT * FROM scenes')
    const lightRooms = getAll('SELECT * FROM light_rooms')
    const deviceRooms = getAll('SELECT * FROM device_rooms')
    const currentState = getAll('SELECT * FROM current_state')
    const hubDevices = getAll('SELECT * FROM hub_devices')

    const backup = {
      version: '3.0.0',
      exported_at: new Date().toISOString(),
      rooms,
      scenes,
      light_rooms: lightRooms,
      device_rooms: deviceRooms,
      current_state: currentState,
      hub_devices: hubDevices,
    }

    res.setHeader('Content-Type', 'application/json')
    res.setHeader(
      'Content-Disposition',
      `attachment; filename=thefairies-backup-${new Date().toISOString().split('T')[0]}.json`,
    )
    res.json(backup)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// POST /restore — restore from JSON backup
router.post('/restore', (req: Request, res: Response) => {
  try {
    const backup = req.body
    if (!backup || !backup.version || !backup.exported_at) {
      res.status(400).json({ error: 'Invalid backup format: missing version or exported_at' })
      return
    }

    const tables = ['rooms', 'scenes', 'light_rooms', 'device_rooms', 'current_state', 'hub_devices']
    const backupKeys: Record<string, string> = {
      rooms: 'rooms',
      scenes: 'scenes',
      light_rooms: 'light_rooms',
      device_rooms: 'device_rooms',
      current_state: 'current_state',
      hub_devices: 'hub_devices',
    }

    // Validate that at least some data is present
    const presentTables = tables.filter((t) => Array.isArray(backup[backupKeys[t]]))
    if (presentTables.length === 0) {
      res.status(400).json({ error: 'No valid table data found in backup' })
      return
    }

    // Use a transaction for atomicity
    const transaction = db.transaction(() => {
      for (const table of presentTables) {
        const rows = backup[backupKeys[table]] as Record<string, unknown>[]
        if (rows.length === 0) continue

        // Clear existing data
        db.prepare(`DELETE FROM ${table}`).run()

        // Insert each row
        const columns = Object.keys(rows[0])
        const placeholders = columns.map(() => '?').join(', ')
        const stmt = db.prepare(
          `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`,
        )
        for (const row of rows) {
          stmt.run(...columns.map((c) => row[c] ?? null))
        }
      }
    })

    transaction()

    res.json({
      success: true,
      restored_tables: presentTables,
      backup_version: backup.version,
      backup_date: backup.exported_at,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// ── Helper: turn off devices, respecting exclusions ─────────────────────────

interface DeviceRoomRow {
  id: number
  device_id: string
  device_label: string
  device_type: string
  room_name: string
  config: string
}

async function runAllOff(excludeRooms: string[] = []): Promise<string[]> {
  const actions: string[] = []

  // 1. Turn off LIFX lights — only in rooms not excluded
  try {
    const allRooms = getAll<{ name: string }>('SELECT name FROM rooms').map(r => r.name)
    const roomsToOff = allRooms.filter(r => !excludeRooms.includes(r))
    if (roomsToOff.length > 0) {
      const lightSelectors: string[] = []
      for (const roomName of roomsToOff) {
        const roomLights = getAll<{ light_selector: string }>(
          'SELECT light_selector FROM light_rooms WHERE room_name = ? AND active = 1',
          [roomName],
        )
        for (const l of roomLights) lightSelectors.push(l.light_selector)
      }
      if (lightSelectors.length > 0) {
        // Batch in groups of 50 (LIFX API limit)
        for (let i = 0; i < lightSelectors.length; i += 50) {
          const batch = lightSelectors.slice(i, i + 50).map(selector => ({
            selector,
            power: 'off' as const,
            duration: 1,
          }))
          await lifxClient.setStates(batch)
        }
        actions.push(`LIFX: turned off lights in ${roomsToOff.length} room(s)`)
      } else {
        actions.push('LIFX: no lights assigned to rooms')
      }
    } else {
      actions.push('LIFX: all rooms excluded, no lights turned off')
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    actions.push(`LIFX error: ${msg}`)
  }

  // 2. Get all device_rooms assignments
  const deviceRows = getAll<DeviceRoomRow>(
    'SELECT * FROM device_rooms ORDER BY room_name',
  )

  // 3. For each switch/dimmer NOT excluded, send 'off' command — run concurrently
  //    Skip parent strips (kasa_strip) — turning off a parent strip kills ALL outlets,
  //    bypassing per-outlet exclude_from_all_off flags. Only control child outlets individually.
  const eligibleDevices = deviceRows.filter((row) => {
    if (row.device_type === 'kasa_strip') return false
    if (excludeRooms.includes(row.room_name)) return false
    let config: Record<string, unknown> = {}
    try { config = JSON.parse(row.config) } catch { config = {} }
    if (config.exclude_from_all_off) return false
    // Skip deactivated devices
    const healthType = row.device_type.startsWith('kasa_') ? 'kasa' : 'hub'
    if (!deviceHealthService.isDeviceActive(healthType, row.device_id)) return false
    return true
  })

  const deviceResults = await Promise.allSettled(
    eligibleDevices.map(async (row): Promise<string> => {
      const type = row.device_type
      if (type === 'switch' || type === 'dimmer') {
        await hubitatClient.sendCommand(row.device_id, 'off')
        return `Hub device off: ${row.device_label}`
      } else if (type === 'twinkly') {
        const dev = getOne<{ ip: string | null }>(
          "SELECT json_extract(attributes, '$.IPAddress') as ip FROM hub_devices WHERE id = ?",
          [row.device_id],
        )
        if (dev?.ip) {
          await twinklyClient.turnOff(dev.ip)
          return `Twinkly off: ${row.device_label}`
        }
        return `Twinkly skip (no IP): ${row.device_label}`
      } else if (type === 'fairy') {
        const dev = findFairyDeviceById(row.device_id)
        if (dev?.address) {
          await fairyDevices.turnOff(dev)
          return `Fairy off: ${row.device_label}`
        }
        return `Fairy skip (no address): ${row.device_label}`
      } else if (type.startsWith('kasa_')) {
        await kasaClient.sendCommand(row.device_id, 'off')
        return `Kasa off: ${row.device_label}`
      }
      return `Skip (unhandled type ${type}): ${row.device_label}`
    }),
  )

  for (const result of deviceResults) {
    if (result.status === 'fulfilled') {
      actions.push(result.value)
    } else {
      const msg = result.reason instanceof Error ? result.reason.message : String(result.reason)
      actions.push(`Device error: ${msg}`)
    }
  }

  // 4. Clear all room scenes
  const roomsToClear = excludeRooms.length > 0
    ? `UPDATE rooms SET current_scene = NULL WHERE name NOT IN (${excludeRooms.map(() => '?').join(',')})`
    : 'UPDATE rooms SET current_scene = NULL'
  run(roomsToClear, excludeRooms.length > 0 ? excludeRooms : [])
  actions.push('Cleared room scenes')

  return actions
}

// POST /all-off — turn off everything except excluded devices
router.post('/all-off', async (req: Request, res: Response) => {
  try {
    const actions = await runAllOff()
    const user = (req as any).user ?? FAIRY_QUEEN

    // Log the action
    log(`${user.name} executed All Off (${actions.length} actions)`, 'system', user)

    emit('scene:change', { action: 'all_off' })
    res.json({ success: true, actions })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// POST /nighttime — Sleep Time mode + all off with bedroom exclusion + room lockout
router.post('/nighttime', async (req: Request, res: Response) => {
  try {
    // Set mode to Sleep Time
    run(
      `INSERT INTO current_state (key, value, updated_at)
       VALUES ('mode', 'Sleep Time', datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )

    // Get excluded rooms from preferences
    const prefRow = getOne<CurrentStateRow>(
      "SELECT * FROM current_state WHERE key = 'pref_night_exclude_rooms'",
    )
    let excludeRooms: string[] = ['Loo']
    try {
      if (prefRow?.value) excludeRooms = JSON.parse(prefRow.value)
    } catch { /* keep default */ }

    const actions = await runAllOff()

    // Lock rooms that were turned off (all rooms except excluded ones)
    const allRoomNames = getAll<{ name: string }>('SELECT name FROM rooms').map(r => r.name)
    const roomsToLock = allRoomNames.filter(r => !excludeRooms.includes(r))
    motionHandler.lockRooms(roomsToLock)

    // Get wake mode for response
    const wakeModeRow = getOne<CurrentStateRow>(
      "SELECT value FROM current_state WHERE key = 'pref_night_wake_mode'",
    )
    const wakeMode = wakeModeRow?.value || 'Morning'

    const nighttimeUser = (req as any).user ?? FAIRY_QUEEN
    log(`${nighttimeUser.name} activated Nighttime (locked ${roomsToLock.length} rooms, wake mode: ${wakeMode})`, 'system', nighttimeUser)

    emit('mode:change', { mode: 'Sleep Time' })
    emit('scene:change', { action: 'nighttime' })
    sonosManager.onLockedStateActivated().catch(() => {})
    res.json({ success: true, mode: 'Sleep Time', excludeRooms, lockedRooms: roomsToLock, wakeMode, actions })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// POST /guest-night — Sleep Time mode + all off with guest room exclusions + room lockout
router.post('/guest-night', async (req: Request, res: Response) => {
  try {
    // Set mode to Sleep Time
    run(
      `INSERT INTO current_state (key, value, updated_at)
       VALUES ('mode', 'Sleep Time', datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )

    // Get excluded rooms from preferences
    const prefRow = getOne<CurrentStateRow>(
      "SELECT * FROM current_state WHERE key = 'pref_guest_night_exclude_rooms'",
    )
    let excludeRooms: string[] = ['Bedroom', 'Loo']
    try {
      if (prefRow?.value) {
        excludeRooms = JSON.parse(prefRow.value)
      } else {
        // Default: Bedroom + rooms tagged 'guest'
        const guestRooms = getAll<{ name: string }>(
          "SELECT name FROM rooms WHERE tags LIKE '%guest%'",
        )
        excludeRooms = ['Bedroom', ...guestRooms.map(r => r.name)]
      }
    } catch { /* keep default */ }

    const actions = await runAllOff(excludeRooms)

    // Lock rooms that were turned off (all rooms except excluded ones)
    const allRoomNames = getAll<{ name: string }>('SELECT name FROM rooms').map(r => r.name)
    const roomsToLock = allRoomNames.filter(r => !excludeRooms.includes(r))
    motionHandler.lockRooms(roomsToLock)

    // Get wake mode for response
    const wakeModeRow = getOne<CurrentStateRow>(
      "SELECT value FROM current_state WHERE key = 'pref_night_wake_mode'",
    )
    const wakeMode = wakeModeRow?.value || 'Morning'

    const guestNightUser = (req as any).user ?? FAIRY_QUEEN
    log(`${guestNightUser.name} activated Guest Night (excluded: ${excludeRooms.join(', ')}, locked ${roomsToLock.length} rooms)`, 'system', guestNightUser)

    emit('mode:change', { mode: 'Sleep Time' })
    emit('scene:change', { action: 'guest_night' })
    sonosManager.onLockedStateActivated().catch(() => {})
    res.json({ success: true, mode: 'Sleep Time', excludeRooms, lockedRooms: roomsToLock, wakeMode, actions })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /night/status — current lockout status
router.get('/night/status', (_req: Request, res: Response) => {
  try {
    const lockedRooms = motionHandler.getLockedRooms()
    const wakeModeRow = getOne<CurrentStateRow>(
      "SELECT value FROM current_state WHERE key = 'pref_night_wake_mode'",
    )
    res.json({
      active: lockedRooms.length > 0,
      lockedRooms,
      wakeMode: wakeModeRow?.value || 'Morning',
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// POST /night/unlock — manually unlock all rooms (emergency override)
router.post('/night/unlock', (req: Request, res: Response) => {
  try {
    const user = (req as any).user ?? FAIRY_QUEEN
    motionHandler.unlockAllRooms()
    log(`${user.name} unlocked all rooms`, 'system', user)
    res.json({ success: true })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// ── Notifications ─────────────────────────────────────────────────────────────

// GET /notifications — list notifications
router.get('/notifications', (req: Request, res: Response) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200)
    const unreadOnly = req.query.unread_only === 'true'
    const category = req.query.category as string | undefined

    const notifications = notificationService.getAll({ limit, unreadOnly, category })
    res.json(notifications)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /notifications/count — unread count (lightweight, for badge)
router.get('/notifications/count', (_req: Request, res: Response) => {
  try {
    const count = notificationService.getUnreadCount()
    res.json({ count })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// PATCH /notifications/:id/read — mark as read
router.patch('/notifications/:id/read', (req: Request, res: Response) => {
  try {
    notificationService.markRead(Number(req.params.id))
    res.json({ success: true })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// POST /notifications/read-all — mark all as read
router.post('/notifications/read-all', (_req: Request, res: Response) => {
  try {
    notificationService.markAllRead()
    res.json({ success: true })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// POST /notifications/:id/dismiss — dismiss single
router.post('/notifications/:id/dismiss', (req: Request, res: Response) => {
  try {
    notificationService.dismiss(Number(req.params.id))
    res.json({ success: true })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// POST /notifications/dismiss-all — dismiss all
router.post('/notifications/dismiss-all', (_req: Request, res: Response) => {
  try {
    notificationService.dismissAll()
    res.json({ success: true })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// ── Device health / deactivation ──────────────────────────────────────────────

// GET /devices/deactivated — list all deactivated devices
router.get('/devices/deactivated', (_req: Request, res: Response) => {
  try {
    const devices = deviceHealthService.getDeactivatedDevices()
    res.json(devices)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /devices/:type/:id/health — get health record for a device
router.get('/devices/:type/:id/health', (req: Request, res: Response) => {
  const type = String(req.params.type)
  const id = String(req.params.id)
  try {
    const health = deviceHealthService.getHealthStatus(type, id)
    res.json(health)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// POST /devices/:type/:id/check — check device connectivity
router.post('/devices/:type/:id/check', async (req: Request, res: Response) => {
  const type = String(req.params.type)
  const id = String(req.params.id)
  if (!['hub', 'kasa', 'lifx'].includes(type)) {
    res.status(400).json({ error: 'Invalid device type. Must be hub, kasa, or lifx.' })
    return
  }
  const deviceType = type as 'hub' | 'kasa' | 'lifx'
  try {
    let online = false
    let message = ''

    switch (deviceType) {
      case 'lifx': {
        const lights = await lifxClient.listBySelector(`id:${id}`)
        const light = Array.isArray(lights) ? lights[0] : null
        online = !!light?.connected
        message = online ? 'Light is connected' : 'Light is not responding'
        break
      }
      case 'kasa': {
        const device = await kasaClient.getDevice(id)
        online = !!device?.is_online
        message = online ? 'Device is online' : 'Device is offline'
        break
      }
      case 'hub': {
        // Fairy devices are the owner's own boards, not Hubitat's: ask the board.
        const fairy = findFairyDeviceById(id)
        if (fairy) await fairyDevices.ping(fairy)
        else await hubitatClient.getDevice(id)
        online = true
        message = 'Device is reachable'
        break
      }
    }

    if (online) {
      deviceHealthService.recordSuccess(deviceType, id)
    } else {
      deviceHealthService.recordFailure(deviceType, id, message)
    }

    res.json({ success: true, online, message })
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    deviceHealthService.recordFailure(deviceType, id, reason)
    res.json({ success: true, online: false, message: 'Device is not reachable' })
  }
})

// POST /devices/:type/:id/deactivate — manually deactivate a device
router.post('/devices/:type/:id/deactivate', (req: Request, res: Response) => {
  const type = String(req.params.type)
  const id = String(req.params.id)
  if (!['hub', 'kasa', 'lifx'].includes(type)) {
    res.status(400).json({ error: 'Invalid device type. Must be hub, kasa, or lifx.' })
    return
  }
  try {
    deviceHealthService.deactivateDevice(type as 'hub' | 'kasa' | 'lifx', id, 'manual')
    emit('device:deactivated', { deviceType: type, deviceId: id })
    res.json({ success: true })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// POST /devices/:type/:id/reactivate — reactivate a deactivated device
router.post('/devices/:type/:id/reactivate', (req: Request, res: Response) => {
  const type = String(req.params.type)
  const id = String(req.params.id)
  if (!['hub', 'kasa', 'lifx'].includes(type)) {
    res.status(400).json({ error: 'Invalid device type. Must be hub, kasa, or lifx.' })
    return
  }
  try {
    const result = deviceHealthService.reactivateDevice(type as 'hub' | 'kasa' | 'lifx', id)
    emit('device:reactivated', { deviceType: type, deviceId: id })
    res.json(result)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// POST /hushing — activate Hushing Home (global scene from current_state)
router.post('/hushing', async (req: Request, res: Response) => {
  try {
    const user = (req as any).user ?? FAIRY_QUEEN
    const sceneRow = getOne<{ value: string }>("SELECT value FROM current_state WHERE key = 'hushing_scene'")
    if (!sceneRow?.value) {
      res.status(400).json({ error: 'No hushing scene configured. Set one in Settings → Hushing Home.' })
      return
    }
    const sceneName = sceneRow.value

    await activateScene(sceneName)

    run(
      `INSERT INTO current_state (key, value, updated_at)
       VALUES ('hushing_active', 'true', datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )

    // Cancel all in-flight automation timers so nothing turns lights off during hush
    timerManager.cancelAll()
    motionHandler.cancelAllRoomTimers()

    const allRooms = getAll<{ name: string }>('SELECT name FROM rooms')
    motionHandler.lockRooms(allRooms.map(r => r.name))
    sonosManager.onLockedStateActivated().catch(() => {})

    log(`${user.name} activated Hushing Home (scene: ${sceneName})`, 'system', user)
    emit('scene:change', { action: 'hushing_activate' })
    res.json({ success: true, sceneName })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// POST /hushing/deactivate — deactivate Hushing Home
router.post('/hushing/deactivate', (req: Request, res: Response) => {
  try {
    const user = (req as any).user ?? FAIRY_QUEEN
    run(
      `INSERT INTO current_state (key, value, updated_at)
       VALUES ('hushing_active', 'false', datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    motionHandler.unlockAllRooms()

    // Resume schedulers — catch up to whatever mode should be active now
    sunModeScheduler.refreshFromDb()
    timeTriggerScheduler.refreshFromDb()

    log(`${user.name} deactivated Hushing Home`, 'system', user)
    emit('scene:change', { action: 'hushing_deactivate' })
    res.json({ success: true })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /hushing/status — get current Hushing Home state
router.get('/hushing/status', (_req: Request, res: Response) => {
  try {
    const activeRow = getOne<{ value: string }>("SELECT value FROM current_state WHERE key = 'hushing_active'")
    const sceneRow = getOne<{ value: string }>("SELECT value FROM current_state WHERE key = 'hushing_scene'")
    res.json({ active: activeRow?.value === 'true', sceneName: sceneRow?.value ?? null })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// PUT /hushing/scene — set or update the global hushing scene
router.put('/hushing/scene', (req: Request, res: Response) => {
  try {
    const { scene } = req.body as { scene: string | null }
    if (scene !== null && typeof scene !== 'string') {
      res.status(400).json({ error: 'scene must be a string or null' })
      return
    }
    if (scene === null) {
      run("DELETE FROM current_state WHERE key = 'hushing_scene'")
    } else {
      run(
        `INSERT INTO current_state (key, value, updated_at)
         VALUES ('hushing_scene', ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        [scene],
      )
    }
    res.json({ sceneName: scene })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

export default router
