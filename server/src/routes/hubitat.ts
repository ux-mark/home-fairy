import { Router, Request, Response } from 'express'
import { z } from 'zod'
import { getAll, getOne, run, db } from '../db/index.js'
import { hubitatClient, type HubitatDevice } from '../lib/hubitat-client.js'
import { deviceHealthService } from '../lib/device-health-service.js'
import { emit } from '../lib/socket.js'
import { endpointOf, macFor, searchNetwork } from '../lib/fairy-discovery.js'
import {
  BOARD_CODES,
  WAVE_MS,
  detectBoardCode,
  fairyDevices,
  findFairyDeviceById,
  normaliseAddress,
  waveHello,
} from '../lib/fairy-devices.js'

const IS_PRODUCTION = process.env.NODE_ENV === 'production'

const router = Router()

interface HubDeviceRow {
  id: number
  label: string
  device_name: string | null
  device_type: string
  capabilities: string
  attributes: string
  config: string
  created_at: string
  updated_at: string
}

interface DeviceRoomRow {
  id: number
  device_id: string
  device_label: string
  device_type: string
  room_name: string
  config: string
  created_at: string
}

// GET /devices — list all hub devices from database
router.get('/devices', (_req: Request, res: Response) => {
  try {
    const rows = getAll<HubDeviceRow>('SELECT * FROM hub_devices ORDER BY label')
    res.json(
      rows.map((r) => {
        let capabilities: unknown = []
        let attributes: unknown = {}
        try { capabilities = JSON.parse(r.capabilities) } catch { capabilities = [] }
        try { attributes = JSON.parse(r.attributes) } catch { attributes = {} }
        return {
          ...r,
          capabilities: Array.isArray(capabilities) ? capabilities : [],
          attributes: attributes && typeof attributes === 'object' ? attributes : {},
        }
      }),
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// POST /devices/sync — pull from Hubitat API and upsert into hub_devices
let syncInProgress = false
router.post('/devices/sync', async (_req: Request, res: Response) => {
  if (syncInProgress) {
    res.status(409).json({ error: 'Device sync already in progress' })
    return
  }
  syncInProgress = true
  try {
    let devices: HubitatDevice[]
    try {
      devices = await hubitatClient.listDevices()
    } catch (connErr) {
      const connMsg = connErr instanceof Error ? connErr.message : String(connErr)
      res.status(503).json({
        error: 'Unable to reach Hubitat hub',
        details: connMsg,
      })
      return
    }

    let newCount = 0
    let updatedCount = 0

    for (const dev of devices) {
      // Get full device details for capabilities/attributes
      let fullDevice: HubitatDevice
      try {
        fullDevice = await hubitatClient.getDevice(dev.id)
      } catch {
        fullDevice = dev
      }

      // Determine device type based on capabilities
      // Hubitat returns mixed arrays of strings and objects — filter to strings only
      const caps = (fullDevice.capabilities ?? [])
        .filter((c: unknown): c is string => typeof c === 'string')
        .map(c => c.toLowerCase())
      let deviceType = 'unknown'
      if (caps.includes('motionsensor') || caps.includes('motion sensor')) {
        deviceType = 'motion'
      } else if (caps.includes('contactsensor') || caps.includes('contact sensor')) {
        deviceType = 'contact'
      } else if (caps.includes('temperaturesensor') || caps.includes('temperature sensor') || caps.includes('temperaturemeasurement') || caps.includes('temperature measurement')) {
        deviceType = 'temperature'
      } else if (caps.includes('switchlevel') || caps.includes('switch level')) {
        deviceType = 'dimmer'
      } else if (caps.includes('switch')) {
        deviceType = 'switch'
      } else if (caps.includes('lock')) {
        deviceType = 'lock'
      } else if (caps.includes('thermostat')) {
        deviceType = 'thermostat'
      } else if (caps.includes('battery')) {
        deviceType = 'sensor'
      }

      // Check if device already exists and if label changed
      const existingDevice = getOne<{ id: number; label: string }>('SELECT id, label FROM hub_devices WHERE id = ?', [fullDevice.id])
      if (existingDevice) {
        updatedCount++
      } else {
        newCount++
      }
      const labelChanged = existingDevice && existingDevice.label !== fullDevice.label

      // Flatten attributes from Hubitat array format [{name, currentValue}] to {name: currentValue}
      let flatAttrs: Record<string, unknown> = {}
      const rawAttrs = fullDevice.attributes
      if (Array.isArray(rawAttrs)) {
        for (const attr of rawAttrs) {
          if (attr && typeof attr === 'object' && 'name' in attr && 'currentValue' in attr) {
            flatAttrs[(attr as { name: string }).name] = (attr as { currentValue: unknown }).currentValue
          }
        }
      } else if (rawAttrs && typeof rawAttrs === 'object') {
        flatAttrs = rawAttrs as Record<string, unknown>
      }

      run(
        `INSERT INTO hub_devices (id, label, device_name, device_type, capabilities, attributes, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           label = excluded.label,
           device_name = excluded.device_name,
           device_type = excluded.device_type,
           capabilities = excluded.capabilities,
           attributes = excluded.attributes,
           updated_at = datetime('now')`,
        [
          fullDevice.id,
          fullDevice.label,
          fullDevice.name ?? null,
          deviceType,
          JSON.stringify(fullDevice.capabilities ?? []),
          JSON.stringify(flatAttrs),
        ],
      )

      // Sync device_rooms.device_label when hub device label changes
      if (labelChanged) {
        run(
          'UPDATE device_rooms SET device_label = ? WHERE device_id = ?',
          [fullDevice.label, String(fullDevice.id)],
        )
        console.log(`[hubitat-sync] Updated device_rooms label: "${existingDevice.label}" → "${fullDevice.label}" (device ${fullDevice.id})`)
      }
    }

    // Remove hub_devices that no longer exist on the hub
    // Compare as strings to avoid number/string type mismatch
    // Skip locally-created devices (negative IDs: fairy, twinkly) — they're not from Hubitat
    const hubIdStrings = new Set(devices.map((d) => String(d.id)))
    const existingRows = getAll<{ id: number; label: string }>('SELECT id, label FROM hub_devices')
    let removedCount = 0
    for (const row of existingRows) {
      if (row.id < 0) continue // locally-created device, not from Hubitat
      if (!hubIdStrings.has(String(row.id))) {
        run('DELETE FROM device_rooms WHERE device_id = ?', [String(row.id)])
        run('DELETE FROM hub_devices WHERE id = ?', [row.id])
        removedCount++
        console.log(`[hubitat-sync] Removed device no longer on hub: ${row.label} (${row.id})`)
      }
    }

    const rows = getAll<HubDeviceRow>('SELECT * FROM hub_devices ORDER BY label')
    res.json({
      synced: devices.length,
      new: newCount,
      updated: updatedCount,
      removed: removedCount,
      devices: rows.map((r) => ({
        ...r,
        capabilities: JSON.parse(r.capabilities),
        attributes: JSON.parse(r.attributes),
      })),
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  } finally {
    syncInProgress = false
  }
})

// GET /devices/:id — get single device
router.get('/devices/:id', (req: Request, res: Response) => {
  try {
    const row = getOne<HubDeviceRow>('SELECT * FROM hub_devices WHERE id = ?', [
      req.params.id,
    ])
    if (!row) {
      res.status(404).json({ error: 'Device not found' })
      return
    }
    res.json({
      ...row,
      capabilities: JSON.parse(row.capabilities),
      attributes: JSON.parse(row.attributes),
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// ── Fairy devices: the owner's own strips, added here rather than synced ──────

const addressField = z.string().transform((value, ctx) => {
  const address = normaliseAddress(value)
  if (!address) {
    ctx.addIssue({ code: 'custom', message: 'Enter a name like work-strip.fairy or an address like 192.168.10.50, with no http:// or slashes' })
    return z.NEVER
  }
  return address
})
const labelField = z.string().trim().min(1, 'Give the strip a name').max(60, 'Keep the name under 60 characters')
const boardCodeField = z.enum(BOARD_CODES)

const findSchema = z.object({ address: addressField })
const waveSchema = z.object({ address: addressField, boardCode: boardCodeField })
const createFairySchema = z.object({
  label: labelField,
  address: addressField,
  boardCode: boardCodeField,
  room_name: z.string().min(1).optional(),
})
const updateFairySchema = z.object({
  label: labelField.optional(),
  address: addressField.optional(),
  boardCode: boardCodeField.optional(),
})

/** Field-level errors, so the form can put each one under its own field. */
function fieldErrors(err: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {}
  for (const issue of err.issues) {
    const key = String(issue.path[0] ?? 'form')
    if (!out[key]) out[key] = issue.message
  }
  return out
}

function fairyClash(label: string | undefined, address: string | undefined, exceptId?: number): Record<string, string> {
  const errors: Record<string, string> = {}
  if (label) {
    const taken = getOne<{ label: string }>(
      'SELECT label FROM hub_devices WHERE lower(label) = lower(?) AND id != ?',
      [label, exceptId ?? 0],
    )
    if (taken) errors.label = `There's already a device called ${taken.label}. Pick another name.`
  }
  if (address) {
    const taken = getOne<{ label: string }>(
      "SELECT label FROM hub_devices WHERE device_type = 'fairy' AND lower(json_extract(attributes, '$.IPAddress')) = ? AND id != ?",
      [address, exceptId ?? 0],
    )
    if (taken) errors.address = `${taken.label} already uses ${address}.`
  }
  return errors
}

// GET /fairy-devices/discover — the Fairy Strips on the home network, and which are already added
router.get('/fairy-devices/discover', async (_req: Request, res: Response) => {
  try {
    const found = await searchNetwork()
    const added = getAll<{ id: number; label: string; attributes: string }>(
      "SELECT id, label, attributes FROM hub_devices WHERE device_type = 'fairy'",
    ).map(row => {
      let attrs: Record<string, unknown> = {}
      try { attrs = JSON.parse(row.attributes) } catch { attrs = {} }
      return {
        id: row.id,
        label: row.label,
        address: typeof attrs.IPAddress === 'string' ? attrs.IPAddress.toLowerCase() : null,
        mac: typeof attrs.mac === 'string' ? attrs.mac : null,
      }
    })
    // The same strip may be saved by name and found by IP, or the other way round: compare where each leads.
    const addedEndpoints = await Promise.all(added.map(d => (d.address ? endpointOf(d.address) : Promise.resolve(null))))
    const strips = await Promise.all(found.map(async strip => {
      const at = await endpointOf(strip.address)
      const index = added.findIndex((d, i) =>
        (strip.mac && d.mac === strip.mac) || d.address === strip.address || (at !== null && addedEndpoints[i] === at))
      const match = index >= 0 ? added[index] : null
      return { ...strip, existing: match ? { id: match.id, label: match.label } : null }
    }))
    res.json({ strips })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// POST /fairy-devices/find — what answers at an address? Changes nothing on the board.
router.post('/fairy-devices/find', async (req: Request, res: Response) => {
  const parsed = findSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', fields: fieldErrors(parsed.error) })
    return
  }
  const address = parsed.data.address
  const boardCode = await detectBoardCode(address)
  // A strip already in Home Fairy at this address, so the form can say so before Add.
  const existing = getOne<{ id: number; label: string }>(
    "SELECT id, label FROM hub_devices WHERE device_type = 'fairy' AND lower(json_extract(attributes, '$.IPAddress')) = ?",
    [address],
  ) ?? null
  res.json({ address, found: boardCode !== null, boardCode, existing })
})

// POST /fairy-devices/wave — a three-second hello, so the owner can see which strip it is.
router.post('/fairy-devices/wave', async (req: Request, res: Response) => {
  const parsed = waveSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', fields: fieldErrors(parsed.error) })
    return
  }
  try {
    await waveHello(parsed.data.address, parsed.data.boardCode)
    res.json({ success: true, seconds: WAVE_MS / 1000 })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(502).json({ error: IS_PRODUCTION ? 'The strip did not answer' : msg })
  }
})

// POST /fairy-devices — add a strip
router.post('/fairy-devices', async (req: Request, res: Response) => {
  try {
    const parsed = createFairySchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'Validation failed', fields: fieldErrors(parsed.error) })
      return
    }
    const body = parsed.data
    const clash = fairyClash(body.label, body.address)
    if (Object.keys(clash).length) {
      res.status(409).json({ error: 'Already in use', fields: clash })
      return
    }
    if (body.room_name && !getOne('SELECT name FROM rooms WHERE name = ?', [body.room_name])) {
      res.status(400).json({ error: 'Validation failed', fields: { room_name: `There is no room called ${body.room_name}` } })
      return
    }

    // Devices made here have negative ids, so a Hubitat sync never mistakes them for its own.
    const lowest = getOne<{ id: number | null }>('SELECT MIN(id) as id FROM hub_devices')?.id ?? 0
    const id = Math.min(lowest, 0) - 1
    const attributes: Record<string, unknown> = { IPAddress: body.address, boardCode: body.boardCode, switch: 'off' }

    db.transaction(() => {
      run(
        `INSERT INTO hub_devices (id, label, device_name, device_type, capabilities, attributes)
         VALUES (?, ?, ?, 'fairy', ?, ?)`,
        [id, body.label, body.address, JSON.stringify(['Switch', 'SwitchLevel']), JSON.stringify(attributes)],
      )
      if (body.room_name) {
        run(
          `INSERT INTO device_rooms (device_id, device_label, device_type, room_name) VALUES (?, ?, 'fairy', ?)`,
          [String(id), body.label, body.room_name],
        )
      }
    })()

    // Known by its MAC from now on, so Home Fairy can follow it if its address changes.
    if (body.boardCode === 'strip') {
      const mac = await macFor(body.address).catch(() => null)
      if (mac) {
        Object.assign(attributes, { mac })
        run('UPDATE hub_devices SET attributes = ? WHERE id = ?', [JSON.stringify(attributes), id])
      }
    }

    emit('device:added', { deviceId: String(id), label: body.label })
    res.status(201).json({ id, label: body.label, device_type: 'fairy', attributes, room_name: body.room_name ?? null })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// PATCH /fairy-devices/:id — change a strip's name, address or board code
router.patch('/fairy-devices/:id', async (req: Request, res: Response) => {
  try {
    const device = findFairyDeviceById(String(req.params.id))
    if (!device) {
      res.status(404).json({ error: 'Fairy device not found' })
      return
    }
    const parsed = updateFairySchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'Validation failed', fields: fieldErrors(parsed.error) })
      return
    }
    const body = parsed.data
    const clash = fairyClash(body.label, body.address, device.id)
    if (Object.keys(clash).length) {
      res.status(409).json({ error: 'Already in use', fields: clash })
      return
    }

    const label = body.label ?? device.label
    const attributes: Record<string, unknown> = {
      ...device.attributes,
      ...(body.address ? { IPAddress: body.address } : {}),
      ...(body.boardCode ? { boardCode: body.boardCode } : {}),
    }
    // A new address may be a different strip: learn its MAC afresh.
    if (body.address && body.address !== device.address) {
      delete attributes.mac
      const mac = await macFor(body.address).catch(() => null)
      if (mac) attributes.mac = mac
    }

    db.transaction(() => {
      run(
        "UPDATE hub_devices SET label = ?, device_name = ?, attributes = ?, updated_at = datetime('now') WHERE id = ?",
        [label, attributes.IPAddress ?? null, JSON.stringify(attributes), device.id],
      )
      if (label !== device.label) {
        run('UPDATE device_rooms SET device_label = ? WHERE device_id = ?', [label, String(device.id)])
        // Scenes name their fairy devices by label: carry the new name into them.
        const scenes = getAll<{ name: string; commands: string }>('SELECT name, commands FROM scenes')
        for (const scene of scenes) {
          let commands: Array<Record<string, unknown>>
          try { commands = JSON.parse(scene.commands) } catch { continue }
          if (!Array.isArray(commands)) continue
          let changed = false
          for (const cmd of commands) {
            if (cmd?.type === 'fairy_device' && cmd.name === device.label) {
              cmd.name = label
              changed = true
            }
          }
          if (changed) run('UPDATE scenes SET commands = ? WHERE name = ?', [JSON.stringify(commands), scene.name])
        }
      }
    })()

    res.json({ id: device.id, label, device_type: 'fairy', attributes })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// POST /devices/:id/command — send command to device
router.post('/devices/:id/command', async (req: Request, res: Response) => {
  try {
    const { command, value } = req.body as {
      command: string
      value?: string | number
    }
    if (!command) {
      res.status(400).json({ error: 'command is required' })
      return
    }

    const deviceId = String(req.params.id)

    // Fairy devices are the owner's own boards, created here: send to the board, not to Hubitat.
    const fairy = findFairyDeviceById(deviceId)
    if (fairy) {
      const name = command.toLowerCase()
      if (!['on', 'off', 'setlevel'].includes(name) || (name === 'setlevel' && !Number.isFinite(Number(value)))) {
        res.status(400).json({ error: `A fairy device takes on, off or setLevel with a number, not ${command}` })
        return
      }
      let result
      try {
        // fairyDevices records the device's health itself.
        if (name === 'off') result = await fairyDevices.turnOff(fairy)
        else if (name === 'on') result = await fairyDevices.turnOn(fairy, { brightness: typeof fairy.attributes.level === 'number' ? fairy.attributes.level : 100 })
        else result = await fairyDevices.setLevel(fairy, Number(value))
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        res.status(502).json({ error: IS_PRODUCTION ? `${fairy.label} did not answer` : msg })
        return
      }
      emit('device:command', { deviceId, command, value })
      res.json({ success: true, result })
      return
    }

    let result: unknown
    if (value !== undefined) {
      result = await hubitatClient.sendCommandWithValue(
        deviceId,
        command,
        value,
      )
    } else {
      result = await hubitatClient.sendCommand(deviceId, command)
    }
    deviceHealthService.recordSuccess('hub', deviceId)
    emit('device:command', { deviceId, command, value })
    res.json({ success: true, result })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const deviceId = String(req.params.id)
    deviceHealthService.recordFailure('hub', deviceId, msg)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /device-rooms — get all device-room assignments
router.get('/device-rooms', (_req: Request, res: Response) => {
  try {
    const rows = getAll<DeviceRoomRow>(
      'SELECT * FROM device_rooms ORDER BY room_name, device_label',
    )
    res.json(
      rows.map((r) => ({
        ...r,
        config: JSON.parse(r.config),
      })),
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// GET /device-rooms/:roomName — get devices for a room
router.get('/device-rooms/:roomName', (req: Request, res: Response) => {
  try {
    const rows = getAll<DeviceRoomRow>(
      'SELECT * FROM device_rooms WHERE room_name = ? ORDER BY device_label',
      [req.params.roomName],
    )
    res.json(
      rows.map((r) => ({
        ...r,
        config: JSON.parse(r.config),
      })),
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

const deviceRoomSchema = z.object({
  device_id: z.string().min(1),
  device_label: z.string().min(1),
  device_type: z.enum(['motion', 'sensor', 'contact', 'temperature', 'switch', 'dimmer', 'light', 'lock', 'thermostat', 'unknown', 'twinkly', 'fairy', 'kasa_plug', 'kasa_strip', 'kasa_outlet', 'kasa_switch', 'kasa_dimmer']),
  room_name: z.string().min(1),
  config: z.record(z.string(), z.unknown()).optional(),
})

// POST /device-rooms — assign device to room
router.post('/device-rooms', (req: Request, res: Response) => {
  try {
    const body = deviceRoomSchema.parse(req.body)

    run(
      `INSERT INTO device_rooms (device_id, device_label, device_type, room_name, config)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(device_id, room_name) DO UPDATE SET
         device_label = excluded.device_label,
         device_type = excluded.device_type,
         config = excluded.config`,
      [
        body.device_id,
        body.device_label,
        body.device_type,
        body.room_name,
        JSON.stringify(body.config ?? {}),
      ],
    )

    const created = getOne<DeviceRoomRow>(
      'SELECT * FROM device_rooms WHERE device_id = ? AND room_name = ?',
      [body.device_id, body.room_name],
    )
    res.status(201).json({
      ...created!,
      config: JSON.parse(created!.config),
    })
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.issues })
      return
    }
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// PATCH /devices/:id/config — update device-level config (e.g. exclude_from_all_off)
router.patch('/devices/:id/config', (req: Request, res: Response) => {
  try {
    const deviceId = String(req.params.id)
    const { config } = req.body as { config?: Record<string, unknown> }
    if (!config || typeof config !== 'object') {
      res.status(400).json({ error: 'config object is required' })
      return
    }

    const existing = getOne<HubDeviceRow>('SELECT * FROM hub_devices WHERE id = ?', [Number(deviceId)])
    if (!existing) {
      res.status(404).json({ error: 'Device not found' })
      return
    }

    let existingConfig: Record<string, unknown> = {}
    try { existingConfig = JSON.parse(existing.config ?? '{}') } catch { existingConfig = {} }
    const merged = { ...existingConfig, ...config }

    run(
      "UPDATE hub_devices SET config = ?, updated_at = datetime('now') WHERE id = ?",
      [JSON.stringify(merged), Number(deviceId)],
    )

    // Also sync to device_rooms if assigned
    run(
      'UPDATE device_rooms SET config = ? WHERE device_id = ?',
      [JSON.stringify(merged), deviceId],
    )

    res.json({ id: Number(deviceId), config: merged })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
  }
})

// PATCH /device-rooms/:deviceId/:roomName/config — merge config fields
router.patch(
  '/device-rooms/:deviceId/:roomName/config',
  (req: Request, res: Response) => {
    try {
      const { config } = req.body as { config?: Record<string, unknown> }
      if (!config || typeof config !== 'object') {
        res.status(400).json({ error: 'config object is required' })
        return
      }

      const existing = getOne<DeviceRoomRow>(
        'SELECT * FROM device_rooms WHERE device_id = ? AND room_name = ?',
        [req.params.deviceId, req.params.roomName],
      )
      if (!existing) {
        res.status(404).json({ error: 'Device-room assignment not found' })
        return
      }

      let existingConfig: Record<string, unknown> = {}
      try { existingConfig = JSON.parse(existing.config) } catch { existingConfig = {} }

      const mergedConfig = { ...existingConfig, ...config }

      run(
        'UPDATE device_rooms SET config = ? WHERE device_id = ? AND room_name = ?',
        [JSON.stringify(mergedConfig), req.params.deviceId, req.params.roomName],
      )

      const updated = getOne<DeviceRoomRow>(
        'SELECT * FROM device_rooms WHERE device_id = ? AND room_name = ?',
        [req.params.deviceId, req.params.roomName],
      )
      res.json({ ...updated!, config: JSON.parse(updated!.config) })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
    }
  },
)

// DELETE /device-rooms/:deviceId/:roomName — remove device from room
router.delete(
  '/device-rooms/:deviceId/:roomName',
  (req: Request, res: Response) => {
    try {
      const existing = getOne<DeviceRoomRow>(
        'SELECT * FROM device_rooms WHERE device_id = ? AND room_name = ?',
        [req.params.deviceId, req.params.roomName],
      )
      if (!existing) {
        res.status(404).json({ error: 'Device-room assignment not found' })
        return
      }
      run('DELETE FROM device_rooms WHERE device_id = ? AND room_name = ?', [
        req.params.deviceId,
        req.params.roomName,
      ])
      res.json({ success: true })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      res.status(500).json({ error: IS_PRODUCTION ? 'Internal server error' : msg })
    }
  },
)

export default router
