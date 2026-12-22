import axios from 'axios'
import type { Track } from '@svrooij/sonos/lib/models'
import { speakerRegistry, SpeakerNotFoundError, type ResolvedRoom } from './speaker-registry.js'
import { deviceAt, type SpeakerDevice } from './sonos-devices.js'
import {
  spotifyServiceTypeFromSid,
  buildSpotifyQueueUri,
  buildSpotifyDidlMetadata,
  type SpotifyServiceInfo,
} from './spotify-didl.js'

/** Sources that are a live stream, not a track: the station name is the media's title. */
const RADIO_PREFIXES = [
  'x-sonosapi-stream:', 'x-sonosapi-radio:', 'x-rincon-mp3radio:', 'x-sonosapi-hls:', 'hls-radio:', 'aac:',
]
/** Library index: page size for ContentDirectory browses, and how long an index lasts. */
const BROWSE_PAGE = 500
const LIBRARY_MAX_AGE_MS = 24 * 60 * 60 * 1000

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 'H:MM:SS' (Sonos's time format) as seconds; 0 for anything else. */
export function hmsToSeconds(value: string | undefined): number {
  if (!value) return 0
  const parts = value.split(':').map(Number)
  if (parts.length !== 3 || parts.some(n => !Number.isFinite(n))) return 0
  return parts[0] * 3600 + parts[1] * 60 + parts[2]
}

/** Seconds as 'HH:MM:SS'. */
export function secondsToHms(total: number): string {
  const s = Math.max(0, Math.floor(total))
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`
}

/** Shuffle and repeat, from and to Sonos's PlayMode. */
export type RepeatMode = 'none' | 'all' | 'one'

export function parsePlayMode(mode: string | undefined): { shuffle: boolean; repeat: RepeatMode } {
  switch ((mode ?? '').toUpperCase()) {
    case 'REPEAT_ALL': return { shuffle: false, repeat: 'all' }
    case 'REPEAT_ONE': return { shuffle: false, repeat: 'one' }
    case 'SHUFFLE_NOREPEAT': return { shuffle: true, repeat: 'none' }
    case 'SHUFFLE': return { shuffle: true, repeat: 'all' }
    case 'SHUFFLE_REPEAT_ONE': return { shuffle: true, repeat: 'one' }
    default: return { shuffle: false, repeat: 'none' }
  }
}

export function composePlayMode(shuffle: boolean, repeat: RepeatMode): string {
  if (shuffle) return repeat === 'all' ? 'SHUFFLE' : repeat === 'one' ? 'SHUFFLE_REPEAT_ONE' : 'SHUFFLE_NOREPEAT'
  return repeat === 'all' ? 'REPEAT_ALL' : repeat === 'one' ? 'REPEAT_ONE' : 'NORMAL'
}

/** A text field from a speaker's answer: the library turns an empty one into `{}`. */
function text(value: unknown): string {
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : ''
}

/** Parsed DIDL metadata, or undefined when the speaker sent none (or an unparsed string). */
function asTrack(meta: Track | string | undefined): Track | undefined {
  return meta && typeof meta === 'object' ? meta : undefined
}

/** A browse result's items (the library returns a string when there are none). */
function browseItems(result: string | Track[]): Track[] {
  return Array.isArray(result) ? result : []
}

/** The upnp:class inside a favourite's resource metadata. */
function upnpClassOf(resMd: string | undefined): string | undefined {
  return resMd?.match(/<upnp:class>([^<]+)<\/upnp:class>/)?.[1]
}

/**
 * Turn what a speaker reports into home-fairy's playback state. `player` is
 * the room's own speaker (volume, mute); everything about what is playing
 * comes from the group's coordinator. Exported for tests.
 */
export function buildPlaybackState(read: {
  transportState: string
  position: { Track: number; TrackDuration: string; TrackMetaData: Track | string; TrackURI: string; RelTime: string }
  media: { CurrentURI: string; CurrentURIMetaData: Track | string }
  playMode: string
  volume: number
  mute: boolean
}): SonosPlaybackState {
  const track = asTrack(read.position.TrackMetaData)
  const media = asTrack(read.media.CurrentURIMetaData)
  const uri = text(read.position.TrackURI)
  const mediaUri = text(read.media.CurrentURI)
  const isRadio = RADIO_PREFIXES.some(p => mediaUri.startsWith(p) || uri.startsWith(p))
  const isLineIn = uri.startsWith('x-rincon-stream:') || uri.startsWith('x-sonos-htastream:')
  const duration = hmsToSeconds(text(read.position.TrackDuration))
  const elapsed = hmsToSeconds(text(read.position.RelTime))
  const state = read.transportState === 'PLAYING' || read.transportState === 'PAUSED_PLAYBACK'
    || read.transportState === 'TRANSITIONING'
    ? read.transportState
    : 'STOPPED'
  return {
    playbackState: state,
    currentTrack: {
      artist: text(track?.Artist),
      title: text(track?.Title) || (isRadio ? text(media?.Title) : ''),
      album: text(track?.Album),
      albumArtUri: text(track?.AlbumArtUri) || text(media?.AlbumArtUri),
      type: isRadio ? 'radio' : isLineIn ? 'line_in' : 'track',
      stationName: isRadio ? text(media?.Title) : undefined,
      uri,
    },
    volume: Number(read.volume) || 0,
    mute: Boolean(read.mute),
    trackNo: Number(read.position.Track) || 0,
    elapsedTime: elapsed,
    elapsedTimeFormatted: secondsToHms(elapsed),
    duration: duration || undefined,
    durationFormatted: duration ? secondsToHms(duration) : undefined,
    currentPlayMode: text(read.playMode) || undefined,
  }
}

/**
 * Pull Spotify's service id out of a ListAvailableServices SOAP response.
 * The descriptor list arrives entity-escaped inside the envelope, so the
 * response is unescaped before scanning the <Service …> tags. Exported for
 * tests.
 */
export function parseSpotifyServiceId(soapResponse: string): number | null {
  const xml = soapResponse
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
  for (const tag of xml.match(/<Service\b[^>]*>/g) ?? []) {
    if (!/\bName="Spotify"/.test(tag)) continue
    const id = tag.match(/\bId="(\d+)"/)
    if (id) return Number(id[1])
  }
  return null
}

export class SonosApiError extends Error {
  status: number | undefined
  constructor(message: string, status?: number) {
    super(message)
    this.name = 'SonosApiError'
    this.status = status
  }
}

export interface SonosTrack {
  artist: string
  title: string
  album: string
  albumArtUri: string
  type: string
  stationName?: string
  uri?: string
}

export interface SonosPlaybackState {
  playbackState: 'PLAYING' | 'PAUSED_PLAYBACK' | 'STOPPED' | 'TRANSITIONING'
  currentTrack: SonosTrack
  volume: number
  mute: boolean
  trackNo: number
  elapsedTime: number
  elapsedTimeFormatted: string
  duration?: number
  durationFormatted?: string
  currentPlayMode?: string
  inputSource?: 'tv' | 'line-in' | null
}

/** Normalize raw Sonos state to handle TV/line-in input sources.
 *  TV input (x-sonos-htastream:) reports PAUSED_PLAYBACK even when active —
 *  override to PLAYING and clean up the track metadata.
 */
function normalizeState(state: SonosPlaybackState): SonosPlaybackState {
  const uri = state.currentTrack.uri ?? ''
  if (uri.startsWith('x-sonos-htastream:')) {
    return {
      ...state,
      playbackState: 'PLAYING',
      inputSource: 'tv',
      currentTrack: {
        ...state.currentTrack,
        title: 'TV',
        artist: '',
        album: '',
        albumArtUri: '',
        stationName: undefined,
      },
    }
  }
  if (uri.startsWith('x-rincon-stream:')) {
    return {
      ...state,
      playbackState: 'PLAYING',
      inputSource: 'line-in',
      currentTrack: {
        ...state.currentTrack,
        title: state.currentTrack.title || 'Line In',
        album: '',
        albumArtUri: '',
      },
    }
  }
  return {
    ...state,
    inputSource: null,
    duration: state.duration,
    durationFormatted: state.durationFormatted,
    currentPlayMode: state.currentPlayMode,
  }
}

export interface SonosMember {
  roomName: string
  uuid: string
}

export interface SonosZone {
  coordinator: {
    roomName: string
    state: SonosPlaybackState
    uuid: string
  }
  members: SonosMember[]
}

export interface SonosFavourite {
  title: string
  uri?: string
  albumArtURI?: string
  contentClass?: string
}

export interface SonosQueueItem {
  title: string
  artist: string
  album: string
  albumArtUri: string
  uri: string
  /** Duration in seconds — present when the speaker reports one */
  duration?: number
}

export interface SonosLibraryArtist {
  name: string
  trackCount: number
  albumCount: number
}

export interface SonosLibraryAlbum {
  name: string
  artist: string
  trackCount: number
}

export interface SonosLibraryTrack {
  title: string
  artist: string
  album: string
  albumArtUri: string
  uri: string
  duration_ms?: number
}

export interface SonosSearchArtist {
  name: string
  trackCount: number
  albumArtUri: string | undefined
}

export interface SonosSearchAlbum {
  name: string
  artist: string
  trackCount: number
  albumArtUri: string | undefined
}

export interface SonosLibrarySearchResult {
  artists: SonosSearchArtist[]
  albums: SonosSearchAlbum[]
  tracks: SonosLibraryTrack[]
}

export interface SonosGenre {
  title: string
  artistCount: number
}

export interface SonosGenreAlbum {
  name: string
  artist: string
  albumArtUri: string
  objectId: string
}

export interface SonosRadioStation {
  title: string
  uri: string
  albumArtUri?: string
}

interface NasLibraryTrack {
  title: string
  artist: string
  album: string
  uri: string
  duration_ms?: number
}

class SonosClient {
  private spotifyService: SpotifyServiceInfo | null = null
  /** The last favourites read, with their resource metadata, for playFavourite. */
  private favouriteItems: Track[] = []

  private handleError(err: unknown, operation: string): never {
    if (err instanceof SpeakerNotFoundError || err instanceof SonosApiError) throw err
    const message = err instanceof Error ? err.message : String(err)
    throw new SonosApiError(`Sonos ${operation} failed: ${message}`)
  }

  /** Run a speaker call, turning any failure into a SonosApiError naming it. */
  private async run<T>(operation: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (err) {
      this.handleError(err, operation)
    }
  }

  /** A room's own speaker and its group's coordinator; 404s when unknown. */
  private async room(speaker: string): Promise<ResolvedRoom> {
    const resolved = await speakerRegistry.resolveRoom(speaker)
    if (resolved) return resolved
    // Topology unreachable or the room unknown: the registry's own lookup
    // (with a fresh discovery) is the last word, and treats a lone speaker
    // as its own coordinator.
    const info = await speakerRegistry.resolveByRoom(speaker)
    if (!info) throw new SpeakerNotFoundError(speaker)
    return { player: info, coordinator: info }
  }

  private async coordinatorOf(speaker: string): Promise<{ device: SpeakerDevice; uuid: string; ip: string }> {
    const { coordinator } = await this.room(speaker)
    return { device: deviceAt(coordinator.ip), uuid: coordinator.uuid, ip: coordinator.ip }
  }

  /** Any reachable speaker, for household-wide reads (favourites, services, library). */
  private async anyDevice(): Promise<SpeakerDevice> {
    let ip = speakerRegistry.anyIp()
    if (!ip) {
      await speakerRegistry.refresh()
      ip = speakerRegistry.anyIp()
    }
    if (!ip) throw new SonosApiError('No Sonos speaker found on the network')
    return deviceAt(ip)
  }

  private async readState(room: ResolvedRoom): Promise<SonosPlaybackState> {
    const coordinator = deviceAt(room.coordinator.ip).AVTransportService
    const player = deviceAt(room.player.ip).RenderingControlService
    const [transport, position, media, settings, volume, mute] = await Promise.all([
      coordinator.GetTransportInfo({ InstanceID: 0 }),
      coordinator.GetPositionInfo({ InstanceID: 0 }),
      coordinator.GetMediaInfo({ InstanceID: 0 }),
      coordinator.GetTransportSettings({ InstanceID: 0 }),
      player.GetVolume({ InstanceID: 0, Channel: 'Master' }),
      player.GetMute({ InstanceID: 0, Channel: 'Master' }),
    ])
    return buildPlaybackState({
      transportState: String(transport.CurrentTransportState),
      position,
      media,
      playMode: String(settings.PlayMode),
      volume: volume.CurrentVolume,
      mute: mute.CurrentMute,
    })
  }

  async getZones(): Promise<SonosZone[]> {
    return this.run('getZones', async () => {
      const groups = await speakerRegistry.topology()
      const zones = await Promise.all(groups.map(async (group): Promise<SonosZone | null> => {
        const lead = { uuid: group.coordinator.uuid, ip: group.coordinator.host, room: group.coordinator.name, model: 'Sonos', lastSeen: Date.now() }
        try {
          const state = await this.readState({ player: lead, coordinator: lead })
          return {
            coordinator: { roomName: group.coordinator.name, uuid: group.coordinator.uuid, state: normalizeState(state) },
            members: group.members.filter(m => !m.Invisible).map(m => ({ roomName: m.name, uuid: m.uuid })),
          }
        } catch (err) {
          console.warn(`[sonos] ${group.coordinator.name} did not answer: ${err instanceof Error ? err.message : err}`)
          return null
        }
      }))
      return zones.filter((z): z is SonosZone => z !== null)
    })
  }

  async getState(speaker: string): Promise<SonosPlaybackState> {
    return this.run(`getState(${speaker})`, async () => normalizeState(await this.readState(await this.room(speaker))))
  }

  async joinGroup(speaker: string, target: string): Promise<void> {
    await this.run(`joinGroup(${speaker}, ${target})`, async () => {
      const { player } = await this.room(speaker)
      const { coordinator } = await this.room(target)
      await deviceAt(player.ip).AVTransportService.SetAVTransportURI({
        InstanceID: 0, CurrentURI: `x-rincon:${coordinator.uuid}`, CurrentURIMetaData: '',
      })
      speakerRegistry.forgetTopology()
    })
  }

  async leaveGroup(speaker: string): Promise<void> {
    await this.run(`leaveGroup(${speaker})`, async () => {
      const { player } = await this.room(speaker)
      await deviceAt(player.ip).AVTransportService.BecomeCoordinatorOfStandaloneGroup({ InstanceID: 0 })
      speakerRegistry.forgetTopology()
    })
  }

  async play(speaker: string): Promise<void> {
    await this.run(`play(${speaker})`, async () => {
      const { device } = await this.coordinatorOf(speaker)
      await device.AVTransportService.Play({ InstanceID: 0, Speed: '1' })
    })
  }

  async pause(speaker: string): Promise<void> {
    await this.run(`pause(${speaker})`, async () => {
      const { device } = await this.coordinatorOf(speaker)
      await device.AVTransportService.Pause({ InstanceID: 0 })
    })
  }

  async stop(speaker: string): Promise<void> {
    await this.run(`stop(${speaker})`, async () => {
      const { device } = await this.coordinatorOf(speaker)
      await device.AVTransportService.Stop({ InstanceID: 0 })
    })
  }

  async next(speaker: string): Promise<void> {
    await this.run(`next(${speaker})`, async () => {
      const { device } = await this.coordinatorOf(speaker)
      await device.AVTransportService.Next({ InstanceID: 0 })
    })
  }

  async previous(speaker: string): Promise<void> {
    await this.run(`previous(${speaker})`, async () => {
      const { device } = await this.coordinatorOf(speaker)
      await device.AVTransportService.Previous({ InstanceID: 0 })
    })
  }

  /** Change shuffle or repeat, keeping the other as it is. */
  private async setPlayMode(speaker: string, change: { shuffle?: boolean; repeat?: RepeatMode }): Promise<void> {
    const { device } = await this.coordinatorOf(speaker)
    const { PlayMode } = await device.AVTransportService.GetTransportSettings({ InstanceID: 0 })
    const current = parsePlayMode(String(PlayMode))
    const next = composePlayMode(change.shuffle ?? current.shuffle, change.repeat ?? current.repeat)
    await device.AVTransportService.SetPlayMode({ InstanceID: 0, NewPlayMode: next as typeof PlayMode })
  }

  async shuffle(speaker: string, enabled: boolean): Promise<void> {
    await this.run(`shuffle(${speaker}, ${enabled})`, () => this.setPlayMode(speaker, { shuffle: enabled }))
  }

  async repeat(speaker: string, enabled: boolean): Promise<void> {
    await this.run(`repeat(${speaker}, ${enabled})`, () => this.setPlayMode(speaker, { repeat: enabled ? 'all' : 'none' }))
  }

  async repeatOne(speaker: string): Promise<void> {
    await this.run(`repeatOne(${speaker})`, () => this.setPlayMode(speaker, { repeat: 'one' }))
  }

  async seek(speaker: string, seconds: number): Promise<void> {
    await this.run(`seek(${speaker}, ${seconds})`, async () => {
      const { device } = await this.coordinatorOf(speaker)
      await device.AVTransportService.Seek({ InstanceID: 0, Unit: 'REL_TIME', Target: secondsToHms(seconds) })
    })
  }

  async getFavourites(): Promise<SonosFavourite[]> {
    return this.run('getFavourites', async () => {
      // Favourites are household-wide: any speaker answers.
      const device = await this.anyDevice()
      const items = await this.browseAll(device, 'FV:2')
      this.favouriteItems = items
      return items.map(item => ({
        title: text(item.Title),
        uri: text(item.TrackUri) || undefined,
        albumArtURI: text(item.AlbumArtUri) || undefined,
        contentClass: upnpClassOf(text(item.ResMD)),
      }))
    })
  }

  /** Point a speaker's group at a URI, without playing it. */
  async setAVTransportURI(speaker: string, uri: string): Promise<void> {
    await this.run(`setAVTransportURI(${speaker})`, async () => {
      const { device } = await this.coordinatorOf(speaker)
      await device.AVTransportService.SetAVTransportURI({ InstanceID: 0, CurrentURI: uri, CurrentURIMetaData: '' })
    })
  }

  /**
   * Play a Sonos favourite by its title. Albums and playlists (containers)
   * replace the queue and play it from the start; stations and tracks play
   * directly. Either way with the favourite's own metadata, which music
   * services need.
   */
  async playFavourite(speaker: string, name: string): Promise<void> {
    await this.run(`playFavourite(${speaker}, ${name})`, async () => {
      const wanted = name.trim().toLowerCase()
      const find = () => this.favouriteItems.find(f => text(f.Title).trim().toLowerCase() === wanted)
      let favourite = find()
      if (!favourite) {
        await this.getFavourites()
        favourite = find()
      }
      const favUri = text(favourite?.TrackUri)
      if (!favourite || !favUri) throw new SonosApiError(`No Sonos favourite called "${name}"`, 404)

      const { device, uuid } = await this.coordinatorOf(speaker)
      const av = device.AVTransportService
      const resMd = text(favourite.ResMD)
      const metadata = escapeXml(resMd)
      const isContainer = favUri.startsWith('x-rincon-cpcontainer:') || (upnpClassOf(resMd) ?? '').includes('container')
      if (isContainer) {
        await av.RemoveAllTracksFromQueue({ InstanceID: 0 })
        await av.AddURIToQueue({
          InstanceID: 0, EnqueuedURI: favUri, EnqueuedURIMetaData: metadata,
          DesiredFirstTrackNumberEnqueued: 0, EnqueueAsNext: false,
        })
        await av.SetAVTransportURI({ InstanceID: 0, CurrentURI: `x-rincon-queue:${uuid}#0`, CurrentURIMetaData: '' })
      } else {
        await av.SetAVTransportURI({ InstanceID: 0, CurrentURI: favUri, CurrentURIMetaData: metadata })
      }
      await av.Play({ InstanceID: 0, Speed: '1' })
    })
  }

  async setVolume(speaker: string, level: number): Promise<void> {
    await this.run(`setVolume(${speaker}, ${level})`, async () => {
      const { player } = await this.room(speaker)
      await deviceAt(player.ip).RenderingControlService.SetVolume({ InstanceID: 0, Channel: 'Master', DesiredVolume: level })
    })
  }

  async setGroupVolume(speaker: string, level: number): Promise<void> {
    await this.run(`setGroupVolume(${speaker}, ${level})`, async () => {
      const { device } = await this.coordinatorOf(speaker)
      await device.GroupRenderingControlService.SetGroupVolume({ InstanceID: 0, DesiredVolume: level })
    })
  }

  private async setMute(speaker: string, muted: boolean): Promise<void> {
    const { player } = await this.room(speaker)
    await deviceAt(player.ip).RenderingControlService.SetMute({ InstanceID: 0, Channel: 'Master', DesiredMute: muted })
  }

  private async setGroupMute(speaker: string, muted: boolean): Promise<void> {
    const { device } = await this.coordinatorOf(speaker)
    await device.GroupRenderingControlService.SetGroupMute({ InstanceID: 0, DesiredMute: muted })
  }

  async mute(speaker: string): Promise<void> {
    await this.run(`mute(${speaker})`, () => this.setMute(speaker, true))
  }

  async unmute(speaker: string): Promise<void> {
    await this.run(`unmute(${speaker})`, () => this.setMute(speaker, false))
  }

  async groupMute(speaker: string): Promise<void> {
    await this.run(`groupMute(${speaker})`, () => this.setGroupMute(speaker, true))
  }

  async groupUnmute(speaker: string): Promise<void> {
    await this.run(`groupUnmute(${speaker})`, () => this.setGroupMute(speaker, false))
  }

  /** The music services this household's favourites come from, by name. */
  async getUserServices(): Promise<string[]> {
    return this.run('getUserServices', async () => {
      const device = await this.anyDevice()
      const services = await device.MusicServicesService.ListAndParseAvailableServices()
      const idToName = new Map<number, string>(services.map(s => [Number(s.Id), s.Name]))

      const favourites = await this.getFavourites()
      const serviceNames = new Set<string>()
      for (const fav of favourites) {
        if (!fav.uri) continue
        const sidMatch = fav.uri.match(/sid=(\d+)/)
        if (sidMatch) {
          const name = idToName.get(Number(sidMatch[1]))
          if (name) serviceNames.add(name)
        }
        if (fav.uri.startsWith('x-sonos-htastream:')) serviceNames.add('TV')
      }
      return Array.from(serviceNames).sort()
    })
  }

  /** Every item under a ContentDirectory object, a page at a time. */
  private async browseAll(device: SpeakerDevice, objectId: string): Promise<Track[]> {
    const items: Track[] = []
    for (let start = 0; ; start += BROWSE_PAGE) {
      const page = await device.ContentDirectoryService.BrowseParsed({
        ObjectID: objectId, BrowseFlag: 'BrowseDirectChildren', Filter: '*',
        StartingIndex: start, RequestedCount: BROWSE_PAGE, SortCriteria: '',
      })
      const batch = browseItems(page.Result)
      items.push(...batch)
      if (batch.length === 0 || items.length >= Number(page.TotalMatches)) return items
    }
  }

  async getQueue(speaker: string): Promise<SonosQueueItem[]> {
    return this.run(`getQueue(${speaker})`, async () => {
      const { device } = await this.coordinatorOf(speaker)
      const items = await this.browseAll(device, 'Q:0')
      return items.map(item => {
        const duration = hmsToSeconds(text(item.Duration))
        return {
          title: text(item.Title),
          artist: text(item.Artist),
          album: text(item.Album),
          albumArtUri: text(item.AlbumArtUri),
          uri: text(item.TrackUri),
          ...(duration ? { duration } : {}),
        }
      })
    })
  }

  async clearQueue(speaker: string): Promise<void> {
    await this.run(`clearQueue(${speaker})`, async () => {
      const { device } = await this.coordinatorOf(speaker)
      await device.AVTransportService.RemoveAllTracksFromQueue({ InstanceID: 0 })
    })
  }

  // ── UPnP SOAP queue management (direct requests to the coordinator) ─────────

  /**
   * Add a track to the queue using UPnP SOAP directly, with the URI sent as
   * is (accents, spaces and all).
   */
  async addToQueueSOAP(speakerIp: string, uri: string): Promise<void> {
    const xmlUri = escapeXml(uri)

    const body = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
  <s:Body>
    <u:AddURIToQueue xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">
      <InstanceID>0</InstanceID>
      <EnqueuedURI>${xmlUri}</EnqueuedURI>
      <EnqueuedURIMetaData></EnqueuedURIMetaData>
      <DesiredFirstTrackNumberEnqueued>0</DesiredFirstTrackNumberEnqueued>
      <EnqueueAsNext>0</EnqueueAsNext>
    </u:AddURIToQueue>
  </s:Body>
</s:Envelope>`
    await axios.post(
      `http://${speakerIp}:1400/MediaRenderer/AVTransport/Control`,
      body,
      {
        headers: {
          'Content-Type': 'text/xml; charset=utf-8',
          'SOAPAction': '"urn:schemas-upnp-org:service:AVTransport:1#AddURIToQueue"',
        },
        timeout: 10_000,
      },
    )
  }

  /**
   * Insert a track as the next track using UPnP SOAP directly, with the URI
   * sent as is.
   *
   * DesiredFirstTrackNumberEnqueued=0 + EnqueueAsNext=1 tells the player to
   * insert immediately after the current track — Sonos resolves the position
   * itself, unlike jishi's spotify.js which passes an explicit trackNo+1 read
   * from possibly-stale event state. Both land in the same place; 0 avoids
   * the stale-trackNo race, so this stays as-is.
   *
   * Music-service URIs (Spotify) are rejected unless `metadata` carries the
   * SA_RINCON DIDL-Lite token — see spotify-didl.ts. NAS file URIs queue
   * fine with empty metadata.
   */
  async playNextSOAP(speakerIp: string, uri: string, metadata = ''): Promise<void> {
    const xmlUri = escapeXml(uri)
    const xmlMetadata = escapeXml(metadata)

    const body = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
  <s:Body>
    <u:AddURIToQueue xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">
      <InstanceID>0</InstanceID>
      <EnqueuedURI>${xmlUri}</EnqueuedURI>
      <EnqueuedURIMetaData>${xmlMetadata}</EnqueuedURIMetaData>
      <DesiredFirstTrackNumberEnqueued>0</DesiredFirstTrackNumberEnqueued>
      <EnqueueAsNext>1</EnqueueAsNext>
    </u:AddURIToQueue>
  </s:Body>
</s:Envelope>`
    await axios.post(
      `http://${speakerIp}:1400/MediaRenderer/AVTransport/Control`,
      body,
      {
        headers: {
          'Content-Type': 'text/xml; charset=utf-8',
          'SOAPAction': '"urn:schemas-upnp-org:service:AVTransport:1#AddURIToQueue"',
        },
        timeout: 10_000,
      },
    )
  }

  /**
   * Resolve the Spotify music-service id registered with this Sonos
   * household via a read-only ListAvailableServices call against any
   * speaker. serviceType is (sid << 8) + 7 — the same derivation
   * sonos-discovery's parse-services helper uses. Cached for the process
   * lifetime: the id only changes if the user relinks Spotify in the Sonos
   * app, which is rare enough that a server restart is an acceptable ask.
   *
   * Throws when Spotify is not registered (e.g. account unlinked): there is
   * then no way to play Spotify on the speakers, and the error says why.
   */
  async getSpotifyService(speakerIp: string): Promise<SpotifyServiceInfo> {
    if (this.spotifyService) return this.spotifyService

    const body = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
  <s:Body>
    <u:ListAvailableServices xmlns:u="urn:schemas-upnp-org:service:MusicServices:1"></u:ListAvailableServices>
  </s:Body>
</s:Envelope>`
    const { data } = await axios.post(
      `http://${speakerIp}:1400/MusicServices/Control`,
      body,
      {
        headers: {
          'Content-Type': 'text/xml; charset=utf-8',
          'SOAPAction': '"urn:schemas-upnp-org:service:MusicServices:1#ListAvailableServices"',
        },
        timeout: 10_000,
        responseType: 'text',
      },
    )

    const sid = parseSpotifyServiceId(typeof data === 'string' ? data : String(data))
    if (sid === null) {
      throw new SonosApiError('Spotify is not registered with this Sonos household')
    }
    this.spotifyService = { sid, serviceType: spotifyServiceTypeFromSid(sid) }
    return this.spotifyService
  }

  /**
   * Remove a track from the queue using UPnP SOAP directly.
   * trackNumber is 1-based (Sonos queue position).
   */
  async removeFromQueueSOAP(speakerIp: string, trackNumber: number): Promise<void> {
    const body = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
  <s:Body>
    <u:RemoveTrackFromQueue xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">
      <InstanceID>0</InstanceID>
      <ObjectID>Q:0/${trackNumber}</ObjectID>
      <UpdateID>0</UpdateID>
    </u:RemoveTrackFromQueue>
  </s:Body>
</s:Envelope>`
    await axios.post(
      `http://${speakerIp}:1400/MediaRenderer/AVTransport/Control`,
      body,
      {
        headers: {
          'Content-Type': 'text/xml; charset=utf-8',
          'SOAPAction': '"urn:schemas-upnp-org:service:AVTransport:1#RemoveTrackFromQueue"',
        },
        timeout: 10_000,
      },
    )
  }

  /**
   * Reorder a track in the queue using UPnP SOAP directly.
   * startIndex and insertBefore are 1-based Sonos queue positions.
   * insertBefore semantics: the track is inserted before that position.
   */
  async reorderQueueSOAP(speakerIp: string, startIndex: number, insertBefore: number): Promise<void> {
    const body = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
  <s:Body>
    <u:ReorderTracksInQueue xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">
      <InstanceID>0</InstanceID>
      <StartingIndex>${startIndex}</StartingIndex>
      <NumberOfTracks>1</NumberOfTracks>
      <InsertBefore>${insertBefore}</InsertBefore>
      <UpdateID>0</UpdateID>
    </u:ReorderTracksInQueue>
  </s:Body>
</s:Envelope>`
    await axios.post(
      `http://${speakerIp}:1400/MediaRenderer/AVTransport/Control`,
      body,
      {
        headers: {
          'Content-Type': 'text/xml; charset=utf-8',
          'SOAPAction': '"urn:schemas-upnp-org:service:AVTransport:1#ReorderTracksInQueue"',
        },
        timeout: 10_000,
      },
    )
  }

  /**
   * Resolve a speaker room name to its IP and UUID via the SpeakerRegistry,
   * which reads the household's topology from the speakers themselves. The
   * registry is the authoritative source — we no longer parse IPs from
   * absoluteAlbumArtUri because those can be stale (DHCP rotation) or wrong
   * (group coordinator pollution).
   */
  async getSpeakerInfoByName(speakerName: string): Promise<{ ip: string; uuid: string } | null> {
    if (!speakerName) {
      // Empty name = "any speaker is fine" (used by art proxy warm-up)
      const ip = speakerRegistry.anyIp()
      if (!ip) return null
      const first = speakerRegistry.list()[0]
      return first ? { ip: first.ip, uuid: first.uuid } : null
    }
    const info = await speakerRegistry.resolveByRoom(speakerName)
    return info ? { ip: info.ip, uuid: info.uuid } : null
  }

  // Backwards-compat wrapper
  async getSpeakerIpByName(speakerName: string): Promise<string | null> {
    const info = await this.getSpeakerInfoByName(speakerName)
    return info?.ip ?? null
  }

  /**
   * Switch the speaker to play from its queue starting at track 1.
   * Uses SOAP to set transport to x-rincon-queue:{UUID}#0, seek to track 1, then play.
   */
  async playQueueFromStart(speakerIp: string, speakerUuid: string): Promise<void> {
    const avTransport = `http://${speakerIp}:1400/MediaRenderer/AVTransport/Control`
    const headers = {
      'Content-Type': 'text/xml; charset=utf-8',
    }

    // 1. Set transport to the queue
    await axios.post(avTransport, `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
  <s:Body>
    <u:SetAVTransportURI xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">
      <InstanceID>0</InstanceID>
      <CurrentURI>x-rincon-queue:${speakerUuid}#0</CurrentURI>
      <CurrentURIMetaData></CurrentURIMetaData>
    </u:SetAVTransportURI>
  </s:Body>
</s:Envelope>`, { headers: { ...headers, SOAPAction: '"urn:schemas-upnp-org:service:AVTransport:1#SetAVTransportURI"' }, timeout: 10_000 })

    // 2. Seek to track 1
    await axios.post(avTransport, `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
  <s:Body>
    <u:Seek xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">
      <InstanceID>0</InstanceID>
      <Unit>TRACK_NR</Unit>
      <Target>1</Target>
    </u:Seek>
  </s:Body>
</s:Envelope>`, { headers: { ...headers, SOAPAction: '"urn:schemas-upnp-org:service:AVTransport:1#Seek"' }, timeout: 10_000 })

    // 3. Play
    await axios.post(avTransport, `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
  <s:Body>
    <u:Play xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">
      <InstanceID>0</InstanceID>
      <Speed>1</Speed>
    </u:Play>
  </s:Body>
</s:Envelope>`, { headers: { ...headers, SOAPAction: '"urn:schemas-upnp-org:service:AVTransport:1#Play"' }, timeout: 10_000 })
  }

  // ── Sonos UPnP browse (genre browsing) ─────────────────────────────────────

  /**
   * Returns any known speaker IP. Used by UPnP browse calls (genre, album,
   * artist listing) which can be served by any speaker on the network — they
   * all expose the same MediaServer/ContentDirectory view of the shared NAS
   * library. The registry guarantees this IP is currently reachable.
   */
  private async getSpeakerIp(): Promise<string | null> {
    const cached = speakerRegistry.anyIp()
    if (cached) return cached
    // Registry not yet warm — kick a refresh and try once more
    await speakerRegistry.refresh()
    return speakerRegistry.anyIp()
  }

  private xmlEscape(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
  }

  private async browseUPnP(speakerIp: string, objectId: string, start = 0, count = 200): Promise<string> {
    const body = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
  <s:Body>
    <u:Browse xmlns:u="urn:schemas-upnp-org:service:ContentDirectory:1">
      <ObjectID>${this.xmlEscape(objectId)}</ObjectID>
      <BrowseFlag>BrowseDirectChildren</BrowseFlag>
      <Filter>*</Filter>
      <StartingIndex>${start}</StartingIndex>
      <RequestedCount>${count}</RequestedCount>
      <SortCriteria></SortCriteria>
    </u:Browse>
  </s:Body>
</s:Envelope>`
    const { data } = await axios.post(
      `http://${speakerIp}:1400/MediaServer/ContentDirectory/Control`,
      body,
      {
        headers: {
          'Content-Type': 'text/xml; charset=utf-8',
          'SOAPAction': '"urn:schemas-upnp-org:service:ContentDirectory:1#Browse"',
        },
        timeout: 10_000,
      },
    )
    return typeof data === 'string' ? data : String(data)
  }

  private decodeXmlEntities(s: string): string {
    return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  }

  async getGenres(): Promise<SonosGenre[]> {
    const ip = await this.getSpeakerIp()
    if (!ip) return []
    try {
      const xml = await this.browseUPnP(ip, 'A:GENRE')
      const decoded = this.decodeXmlEntities(xml)
      const titles = [...decoded.matchAll(/<dc:title>([^<]+)<\/dc:title>/g)].map(m => m[1])
      const counts = [...decoded.matchAll(/<childCount>(\d+)<\/childCount>/g)].map(m => Number(m[1]))
      return titles.map((title, i) => ({
        title: this.decodeXmlEntities(title),
        artistCount: counts[i] ?? 0,
      }))
    } catch {
      return []
    }
  }

  async getGenreAlbums(genre: string): Promise<SonosGenreAlbum[]> {
    const ip = await this.getSpeakerIp()
    if (!ip) return []
    try {
      // First get all artists in this genre
      const artistXml = await this.browseUPnP(ip, `A:GENRE/${genre}`)
      const decoded = this.decodeXmlEntities(artistXml)
      const artistNames = [...decoded.matchAll(/<dc:title>([^<]+)<\/dc:title>/g)]
        .map(m => this.decodeXmlEntities(m[1]))
        .filter(n => n !== 'All')

      // Then browse each artist to get their albums (with art)
      const albums: SonosGenreAlbum[] = []
      for (const artist of artistNames) {
        try {
          const albumXml = await this.browseUPnP(ip, `A:GENRE/${genre}/${artist}`)
          const albumDecoded = this.decodeXmlEntities(albumXml)
          // Parse containers (albums)
          const containers = [...albumDecoded.matchAll(/<container[^>]*id="([^"]*)"[^>]*>(.*?)<\/container>/gs)]
          for (const [, id, content] of containers) {
            const title = content.match(/<dc:title>([^<]+)<\/dc:title>/)
            const art = content.match(/<upnp:albumArtURI>([^<]+)<\/upnp:albumArtURI>/)
            const name = title ? this.decodeXmlEntities(title[1]) : ''
            if (name === 'All') continue
            const artUri = art ? this.decodeXmlEntities(art[1]) : ''
            // Convert relative art URI to absolute using speaker IP
            const absoluteArt = artUri.startsWith('/') ? `http://${ip}:1400${artUri}` : artUri
            albums.push({
              name,
              artist,
              albumArtUri: absoluteArt,
              objectId: this.decodeXmlEntities(id),
            })
          }
        } catch { /* skip artist on error */ }
      }
      // Merge albums that appear under multiple artists (compilations)
      const albumMap = new Map<string, SonosGenreAlbum>()
      const artistsByAlbum = new Map<string, Set<string>>()
      for (const album of albums) {
        const existing = albumMap.get(album.name)
        if (existing) {
          artistsByAlbum.get(album.name)!.add(album.artist)
        } else {
          albumMap.set(album.name, album)
          artistsByAlbum.set(album.name, new Set([album.artist]))
        }
      }
      // Mark multi-artist albums as "Various Artists"
      return Array.from(albumMap.values()).map(album => {
        const artists = artistsByAlbum.get(album.name)!
        return {
          ...album,
          artist: artists.size > 1 ? 'Various Artists' : album.artist,
        }
      })
    } catch {
      return []
    }
  }

  async getGenreAlbumTracks(objectId: string): Promise<SonosLibraryTrack[]> {
    const ip = await this.getSpeakerIp()
    if (!ip) return []
    try {
      const xml = await this.browseUPnP(ip, objectId, 0, 500)
      const decoded = this.decodeXmlEntities(xml)
      const items = [...decoded.matchAll(/<item[^>]*>(.*?)<\/item>/gs)]
      return items.map(([, content]) => {
        const title = content.match(/<dc:title>([^<]+)<\/dc:title>/)
        const creator = content.match(/<dc:creator>([^<]+)<\/dc:creator>/)
        const album = content.match(/<upnp:album>([^<]+)<\/upnp:album>/)
        const art = content.match(/<upnp:albumArtURI>([^<]+)<\/upnp:albumArtURI>/)
        const uri = content.match(/<res[^>]*>([^<]+)<\/res>/)
        const artUri = art ? this.decodeXmlEntities(art[1]) : ''
        const absoluteArt = artUri.startsWith('/') ? `http://${ip}:1400${artUri}` : artUri
        return {
          title: title ? this.decodeXmlEntities(title[1]) : '',
          artist: creator ? this.decodeXmlEntities(creator[1]) : '',
          album: album ? this.decodeXmlEntities(album[1]) : '',
          albumArtUri: absoluteArt,
          uri: uri ? this.decodeXmlEntities(uri[1]) : '',
        }
      })
    } catch (err) {
      console.error('[browseAlbumTracks] UPnP browse failed for objectId:', objectId, err)
      return []
    }
  }

  // ── UPnP album/artist browsing (with artwork) ──────────────────────────────

  private parseContainers(xml: string, ip: string): Array<{ title: string; artist: string; albumArtUri: string; objectId: string }> {
    const decoded = this.decodeXmlEntities(xml)
    const containers = [...decoded.matchAll(/<container[^>]*id="([^"]*)"[^>]*>(.*?)<\/container>/gs)]
    return containers.map(([, id, content]) => {
      const title = content.match(/<dc:title>([^<]+)<\/dc:title>/)
      const creator = content.match(/<dc:creator>([^<]+)<\/dc:creator>/)
      const art = content.match(/<upnp:albumArtURI>([^<]+)<\/upnp:albumArtURI>/)
      const name = title ? this.decodeXmlEntities(title[1]) : ''
      const artUri = art ? this.decodeXmlEntities(art[1]) : ''
      const absoluteArt = artUri.startsWith('/') ? `http://${ip}:1400${artUri}` : artUri
      return {
        title: name,
        artist: creator ? this.decodeXmlEntities(creator[1]) : '',
        albumArtUri: absoluteArt,
        objectId: this.decodeXmlEntities(id),
      }
    }).filter(c => c.title !== 'All')
  }

  async browseAlbumsWithArt(): Promise<SonosGenreAlbum[]> {
    const ip = await this.getSpeakerIp()
    if (!ip) return []
    try {
      // Browse all albums — paginate in batches of 200
      const allAlbums: SonosGenreAlbum[] = []
      let start = 0
      const batchSize = 200
      while (true) {
        const xml = await this.browseUPnP(ip, 'A:ALBUM', start, batchSize)
        const decoded = this.decodeXmlEntities(xml)
        const totalMatch = decoded.match(/<TotalMatches>(\d+)<\/TotalMatches>/)
        const total = totalMatch ? Number(totalMatch[1]) : 0
        const containers = this.parseContainers(xml, ip)
        for (const c of containers) {
          allAlbums.push({
            name: c.title,
            artist: c.artist,
            albumArtUri: c.albumArtUri,
            objectId: c.objectId,
          })
        }
        start += batchSize
        if (start >= total || containers.length === 0) break
      }
      // Populate album art cache for use by getArtistTracks etc.
      for (const a of allAlbums) {
        if (a.albumArtUri) {
          this.albumArtCache.set(`${a.artist}\0${a.name}`, a.albumArtUri)
        }
      }
      return allAlbums
    } catch {
      return []
    }
  }

  /** Ensure album art cache is populated (lazy — runs once on first lookup) */
  private albumArtCacheReady: Promise<void> | null = null
  private ensureAlbumArtCache(): Promise<void> {
    if (this.albumArtCache.size > 0) return Promise.resolve()
    if (!this.albumArtCacheReady) {
      this.albumArtCacheReady = this.browseAlbumsWithArt().then(() => { this.albumArtCacheReady = null })
    }
    return this.albumArtCacheReady
  }

  /** Look up cached album art URI by artist + album name */
  private lookupAlbumArt(artist: string, album: string): string {
    return this.albumArtCache.get(`${artist}\0${album}`) ?? ''
  }

  async browseAlbumTracks(objectId: string): Promise<SonosLibraryTrack[]> {
    // Reuse getGenreAlbumTracks — same UPnP browse logic
    return this.getGenreAlbumTracks(objectId)
  }

  // ── NAS library index (the speakers' own ContentDirectory) ─────────────────

  /**
   * Every track in the household's music library, read from any speaker's
   * ContentDirectory (`A:TRACKS`) and held in memory. Loaded on first use and
   * again once a day; reads never wait for a reload, except
   * ensureLibraryLoaded, which waits for a first load.
   */
  private libraryCache: NasLibraryTrack[] = []
  private libraryLoadedAt = 0
  private libraryLoading: Promise<void> | null = null
  /** artist+album → albumArtUri lookup, populated by browseAlbumsWithArt */
  private albumArtCache = new Map<string, string>()

  private loadLibrary(): Promise<void> {
    if (!this.libraryLoading) {
      this.libraryLoading = (async () => {
        try {
          const device = await this.anyDevice()
          const items = await this.browseAll(device, 'A:TRACKS')
          this.libraryCache = items.map(item => {
            const seconds = hmsToSeconds(text(item.Duration))
            return {
              title: text(item.Title),
              artist: text(item.Artist),
              album: text(item.Album),
              uri: text(item.TrackUri),
              ...(seconds ? { duration_ms: seconds * 1000 } : {}),
            }
          })
          this.libraryLoadedAt = Date.now()
        } catch (err) {
          console.warn(`[sonos] music library index not loaded: ${err instanceof Error ? err.message : err}`)
        }
      })().finally(() => { this.libraryLoading = null })
    }
    return this.libraryLoading
  }

  private readLibraryCache(): NasLibraryTrack[] {
    if (Date.now() - this.libraryLoadedAt > LIBRARY_MAX_AGE_MS) void this.loadLibrary()
    return this.libraryCache
  }

  async ensureLibraryLoaded(): Promise<boolean> {
    if (this.libraryCache.length === 0) await this.loadLibrary()
    return this.readLibraryCache().length > 0
  }

  getLibraryArtists(): SonosLibraryArtist[] {
    const tracks = this.readLibraryCache()
    const artistMap = new Map<string, { albums: Set<string>; count: number }>()
    for (const t of tracks) {
      if (!t.artist) continue
      const entry = artistMap.get(t.artist)
      if (entry) {
        entry.count++
        if (t.album) entry.albums.add(t.album)
      } else {
        artistMap.set(t.artist, { albums: new Set(t.album ? [t.album] : []), count: 1 })
      }
    }
    return Array.from(artistMap.entries())
      .map(([name, { albums, count }]) => ({ name, trackCount: count, albumCount: albums.size }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  getLibraryAlbums(): SonosLibraryAlbum[] {
    const tracks = this.readLibraryCache()
    const albumMap = new Map<string, { artist: string; count: number }>()
    for (const t of tracks) {
      if (!t.album) continue
      const key = `${t.artist}\0${t.album}`
      const entry = albumMap.get(key)
      if (entry) { entry.count++ }
      else { albumMap.set(key, { artist: t.artist, count: 1 }) }
    }
    return Array.from(albumMap.entries())
      .map(([key, { artist, count }]) => ({ name: key.split('\0')[1], artist, trackCount: count }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  async getArtistTracks(artist: string): Promise<SonosLibraryTrack[]> {
    await this.ensureAlbumArtCache()
    return this.readLibraryCache()
      .filter(t => t.artist === artist)
      .map(t => ({ ...t, albumArtUri: this.lookupAlbumArt(t.artist, t.album) }))
  }

  async getAlbumTracks(artist: string, album: string): Promise<SonosLibraryTrack[]> {
    await this.ensureAlbumArtCache()
    return this.readLibraryCache()
      .filter(t => t.artist === artist && t.album === album)
      .map(t => ({ ...t, albumArtUri: this.lookupAlbumArt(t.artist, t.album) }))
  }

  async searchLibrary(query: string): Promise<SonosLibrarySearchResult> {
    await this.ensureAlbumArtCache()
    const tracks = this.readLibraryCache()
    const q = query.toLowerCase()
    const matching = tracks
      .filter(t => t.title.toLowerCase().includes(q) || t.artist.toLowerCase().includes(q) || t.album.toLowerCase().includes(q))

    // Build deduplicated artists from matching tracks
    const artistMap = new Map<string, { trackCount: number; albumArtUri: string | undefined }>()
    for (const t of matching) {
      if (!t.artist) continue
      const existing = artistMap.get(t.artist)
      if (existing) {
        existing.trackCount++
      } else {
        artistMap.set(t.artist, {
          trackCount: 1,
          albumArtUri: this.lookupAlbumArt(t.artist, t.album),
        })
      }
    }
    const artists: SonosSearchArtist[] = Array.from(artistMap.entries())
      .map(([name, { trackCount, albumArtUri }]) => ({ name, trackCount, albumArtUri }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 20)

    // Build deduplicated albums from matching tracks
    const albumMap = new Map<string, { artist: string; trackCount: number; albumArtUri: string | undefined }>()
    for (const t of matching) {
      if (!t.album) continue
      const key = `${t.artist}\0${t.album}`
      const existing = albumMap.get(key)
      if (existing) {
        existing.trackCount++
      } else {
        albumMap.set(key, {
          artist: t.artist,
          trackCount: 1,
          albumArtUri: this.lookupAlbumArt(t.artist, t.album),
        })
      }
    }
    const albums: SonosSearchAlbum[] = Array.from(albumMap.entries())
      .map(([key, { artist, trackCount, albumArtUri }]) => ({
        name: key.split('\0')[1],
        artist,
        trackCount,
        albumArtUri,
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 20)

    const matchingTracks = matching
      .slice(0, 50)
      .map(t => ({ ...t, albumArtUri: this.lookupAlbumArt(t.artist, t.album) }))

    return { artists, albums, tracks: matchingTracks }
  }

  async getAllLibraryTracks(): Promise<SonosLibraryTrack[]> {
    await this.ensureAlbumArtCache()
    return this.readLibraryCache()
      .map(t => ({ ...t, albumArtUri: this.lookupAlbumArt(t.artist, t.album) }))
      .sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }))
  }

  async getRadioStations(): Promise<SonosRadioStation[]> {
    // Radio stations are the household's favourites that are broadcasts
    const favourites = await this.getFavourites()
    return favourites
      .filter(f => f.contentClass?.startsWith('object.item.audioItem.audioBroadcast'))
      .map(f => ({
        title: f.title,
        uri: f.uri ?? '',
        albumArtUri: f.albumArtURI,
      }))
  }

  async isAvailable(): Promise<boolean> {
    try {
      await speakerRegistry.topology()
      return true
    } catch {
      return false
    }
  }

  async testSpotifyPlayback(speaker: string, uri: string): Promise<{
    played: boolean
    playbackState: string
    currentTrack: SonosTrack
    error?: string
  }> {
    try {
      await this.playSpotifyUri(speaker, uri, 'now')
      // Wait 2 seconds for Sonos to begin playback
      await new Promise(resolve => setTimeout(resolve, 2000))
      const state = await this.getState(speaker)
      return {
        played: state.playbackState === 'PLAYING',
        playbackState: state.playbackState,
        currentTrack: state.currentTrack,
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      return {
        played: false,
        playbackState: 'STOPPED',
        currentTrack: { artist: '', title: '', album: '', albumArtUri: '', type: 'track' },
        error,
      }
    }
  }

  /**
   * Jump to a track in a room's queue (1-based). When the group is playing
   * something other than its queue (radio, line-in, TV), a Seek on the queue
   * is refused, so the group is switched to its queue first and started.
   */
  async playQueueTrack(speaker: string, trackNumber: number): Promise<void> {
    await this.run(`playQueueTrack(${speaker}, ${trackNumber})`, async () => {
      const { device, uuid } = await this.coordinatorOf(speaker)
      const av = device.AVTransportService
      const media = await av.GetMediaInfo({ InstanceID: 0 })
      const onQueue = text(media.CurrentURI).startsWith('x-rincon-queue:')
      if (!onQueue) {
        await av.SetAVTransportURI({ InstanceID: 0, CurrentURI: `x-rincon-queue:${uuid}#0`, CurrentURIMetaData: '' })
      }
      await av.Seek({ InstanceID: 0, Unit: 'TRACK_NR', Target: String(trackNumber) })
      if (!onQueue) await av.Play({ InstanceID: 0, Speed: '1' })
    })
  }

  /**
   * Play or queue a Spotify URI (track, album, playlist, artist) on a
   * speaker's group, through the household's linked Spotify account:
   * - 'queue' adds it to the end of the queue;
   * - 'next' inserts it after the current track (the speaker picks the spot);
   * - 'now' inserts it next, switches the group to its queue if it was
   *   playing something else, jumps to it and plays.
   */
  async playSpotifyUri(speaker: string, spotifyUri: string, action: 'now' | 'queue' | 'next' = 'now'): Promise<void> {
    await this.run(`playSpotifyUri(${speaker}, ${spotifyUri}, ${action})`, async () => {
      const { device, uuid, ip } = await this.coordinatorOf(speaker)
      const service = await this.getSpotifyService(ip)
      const av = device.AVTransportService
      const added = await av.AddURIToQueue({
        InstanceID: 0,
        EnqueuedURI: buildSpotifyQueueUri(spotifyUri, service.sid),
        EnqueuedURIMetaData: escapeXml(buildSpotifyDidlMetadata(spotifyUri, service.serviceType)),
        DesiredFirstTrackNumberEnqueued: 0,
        EnqueueAsNext: action !== 'queue',
      })
      if (action !== 'now') return
      const media = await av.GetMediaInfo({ InstanceID: 0 })
      if (!text(media.CurrentURI).startsWith('x-rincon-queue:')) {
        await av.SetAVTransportURI({ InstanceID: 0, CurrentURI: `x-rincon-queue:${uuid}#0`, CurrentURIMetaData: '' })
      }
      await av.Seek({ InstanceID: 0, Unit: 'TRACK_NR', Target: String(added.FirstTrackNumberEnqueued) })
      await av.Play({ InstanceID: 0, Speed: '1' })
    })
  }
}

export const sonosClient = new SonosClient()
