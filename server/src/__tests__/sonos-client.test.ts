/**
 * The Sonos client talks to speakers through @svrooij/sonos. These tests swap
 * the device factory for stubs and the registry's topology for a fixed
 * household, then check what each method asks the speakers to do and what it
 * makes of their answers. No Sonos hardware is needed.
 */
import { describe, test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import type { ZoneGroup, ZoneMember } from '@svrooij/sonos/lib/models'

const {
  sonosClient, buildPlaybackState, parsePlayMode, composePlayMode, hmsToSeconds, secondsToHms,
} = await import('../lib/sonos-client.js')
const { speakerRegistry } = await import('../lib/speaker-registry.js')
const { setSonosDeviceFactory } = await import('../lib/sonos-devices.js')
type SpeakerDevice = import('../lib/sonos-devices.js').SpeakerDevice

function member(name: string, host: string, uuid: string, extra: Partial<ZoneMember> = {}): ZoneMember {
  return {
    name, host, uuid, port: 1400, Icon: '', MicEnabled: false, Invisible: false,
    SoftwareVersion: '', SwGen: '', TVConfigurationError: 0, ...extra,
  } as ZoneMember
}

const kitchen = member('Kitchen', '10.0.0.2', 'RINCON_K')
const living = member('Living Room', '10.0.0.3', 'RINCON_L')
const livingSub = member('Living Room', '10.0.0.4', 'RINCON_LS', { Invisible: true })
const loo = member('Loo', '10.0.0.5', 'RINCON_O')

/** Kitchen leads Kitchen + Living Room (with an invisible second speaker); Loo plays alone. */
const HOUSEHOLD: ZoneGroup[] = [
  { groupId: 'G1', name: 'Kitchen + 1', coordinator: kitchen, members: [kitchen, living, livingSub] },
  { groupId: 'G2', name: 'Loo', coordinator: loo, members: [loo] },
]

/** One stub speaker: answers reads from `reads`, records every call. */
interface Stub {
  calls: Array<[string, unknown]>
  reads: Record<string, unknown>
}

const stubs = new Map<string, Stub>()

function stubFor(host: string): Stub {
  let stub = stubs.get(host)
  if (!stub) {
    stub = { calls: [], reads: {} }
    stubs.set(host, stub)
  }
  return stub
}

/** A service whose every method records its call and returns reads[method] (or true). */
function service(host: string): unknown {
  return new Proxy({}, {
    get: (_t, method: string) => async (input: unknown) => {
      const stub = stubFor(host)
      stub.calls.push([method, input])
      const answer = stub.reads[method]
      if (answer instanceof Error) throw answer
      return typeof answer === 'function' ? (answer as (i: unknown) => unknown)(input) : answer ?? true
    },
  })
}

const PLAYING_TRACK = {
  GetTransportInfo: { CurrentTransportState: 'PLAYING' },
  GetPositionInfo: {
    Track: 3, TrackDuration: '0:03:30', RelTime: '0:01:05', TrackURI: 'x-file-cifs://nas/music/a.flac',
    TrackMetaData: { Title: 'Song', Artist: 'Band', Album: 'Record', AlbumArtUri: 'http://10.0.0.2:1400/getaa?u=a' },
  },
  GetMediaInfo: { CurrentURI: 'x-rincon-queue:RINCON_K#0', CurrentURIMetaData: '' },
  GetTransportSettings: { PlayMode: 'SHUFFLE_NOREPEAT' },
  GetVolume: { CurrentVolume: 25 },
  GetMute: { CurrentMute: false },
}

let originalTopology: typeof speakerRegistry.topology
let originalAnyIp: typeof speakerRegistry.anyIp

beforeEach(() => {
  stubs.clear()
  setSonosDeviceFactory((host) => {
    const s = service(host)
    return {
      AVTransportService: s, RenderingControlService: s, GroupRenderingControlService: s,
      ContentDirectoryService: s, ZoneGroupTopologyService: s, MusicServicesService: s,
    } as unknown as SpeakerDevice
  })
  originalTopology = speakerRegistry.topology
  originalAnyIp = speakerRegistry.anyIp
  speakerRegistry.topology = async () => HOUSEHOLD
  speakerRegistry.anyIp = () => '10.0.0.2'
})

afterEach(() => {
  setSonosDeviceFactory(null)
  speakerRegistry.topology = originalTopology
  speakerRegistry.anyIp = originalAnyIp
})

describe('time and play mode', () => {
  test('Sonos times convert both ways', () => {
    assert.equal(hmsToSeconds('1:02:03'), 3723)
    assert.equal(hmsToSeconds('NOT_IMPLEMENTED'), 0)
    assert.equal(secondsToHms(3723), '01:02:03')
  })

  test('every play mode round-trips through shuffle and repeat', () => {
    for (const mode of ['NORMAL', 'REPEAT_ALL', 'REPEAT_ONE', 'SHUFFLE_NOREPEAT', 'SHUFFLE', 'SHUFFLE_REPEAT_ONE']) {
      const { shuffle, repeat } = parsePlayMode(mode)
      assert.equal(composePlayMode(shuffle, repeat), mode)
    }
  })
})

describe('buildPlaybackState', () => {
  test('a library track', () => {
    const state = buildPlaybackState({
      transportState: 'PLAYING',
      position: PLAYING_TRACK.GetPositionInfo,
      media: PLAYING_TRACK.GetMediaInfo,
      playMode: 'SHUFFLE_NOREPEAT',
      volume: 25,
      mute: false,
    })
    assert.equal(state.playbackState, 'PLAYING')
    assert.deepEqual(state.currentTrack, {
      artist: 'Band', title: 'Song', album: 'Record', albumArtUri: 'http://10.0.0.2:1400/getaa?u=a',
      type: 'track', stationName: undefined, uri: 'x-file-cifs://nas/music/a.flac',
    })
    assert.equal(state.trackNo, 3)
    assert.equal(state.elapsedTime, 65)
    assert.equal(state.elapsedTimeFormatted, '00:01:05')
    assert.equal(state.duration, 210)
    assert.equal(state.currentPlayMode, 'SHUFFLE_NOREPEAT')
  })

  test('a radio station takes its name from the media, the song from the stream', () => {
    const state = buildPlaybackState({
      transportState: 'PLAYING',
      position: {
        Track: 1, TrackDuration: '0:00:00', RelTime: '0:10:00', TrackURI: 'x-sonosapi-stream:s15060?sid=254',
        TrackMetaData: { Title: 'Morning Ireland', Artist: 'RTÉ' },
      },
      media: { CurrentURI: 'x-sonosapi-stream:s15060?sid=254', CurrentURIMetaData: { Title: 'RTÉ Radio 1' } },
      playMode: 'NORMAL',
      volume: 10,
      mute: false,
    })
    assert.equal(state.currentTrack.type, 'radio')
    assert.equal(state.currentTrack.stationName, 'RTÉ Radio 1')
    assert.equal(state.currentTrack.title, 'Morning Ireland')
    assert.equal(state.duration, undefined)
  })

  test('nothing loaded reads as stopped', () => {
    const state = buildPlaybackState({
      transportState: 'NO_MEDIA_PRESENT',
      position: { Track: 0, TrackDuration: '', RelTime: '', TrackURI: '', TrackMetaData: '' },
      media: { CurrentURI: '', CurrentURIMetaData: '' },
      playMode: 'NORMAL',
      volume: 0,
      mute: true,
    })
    assert.equal(state.playbackState, 'STOPPED')
    assert.equal(state.currentTrack.title, '')
    assert.equal(state.mute, true)
  })

  test('empty fields, which the library hands back as {}, read as empty', () => {
    const empty = {} as unknown as string
    const state = buildPlaybackState({
      transportState: 'STOPPED',
      position: { Track: 0, TrackDuration: empty, RelTime: empty, TrackURI: empty, TrackMetaData: {} },
      media: { CurrentURI: empty, CurrentURIMetaData: {} },
      playMode: 'NORMAL',
      volume: 12,
      mute: false,
    })
    assert.equal(state.currentTrack.uri, '')
    assert.equal(state.currentTrack.type, 'track')
    assert.equal(state.currentTrack.title, '')
    assert.equal(state.elapsedTime, 0)
  })
})

describe('zones and state', () => {
  test('zones: one per group, invisible speakers left out, coordinator state read', async () => {
    for (const host of ['10.0.0.2', '10.0.0.5']) Object.assign(stubFor(host).reads, PLAYING_TRACK)
    const zones = await sonosClient.getZones()
    assert.equal(zones.length, 2)
    assert.equal(zones[0].coordinator.roomName, 'Kitchen')
    assert.deepEqual(zones[0].members, [
      { roomName: 'Kitchen', uuid: 'RINCON_K' },
      { roomName: 'Living Room', uuid: 'RINCON_L' },
    ])
    assert.equal(zones[0].coordinator.state.currentTrack.title, 'Song')
    assert.equal(zones[1].members.length, 1)
  })

  test('zones: a group whose coordinator does not answer is left out', async () => {
    Object.assign(stubFor('10.0.0.2').reads, PLAYING_TRACK)
    Object.assign(stubFor('10.0.0.5').reads, { GetTransportInfo: new Error('connect EHOSTUNREACH') })
    const zones = await sonosClient.getZones()
    assert.deepEqual(zones.map(z => z.coordinator.roomName), ['Kitchen'])
  })

  test("a grouped room's state: what plays from the coordinator, volume from the room", async () => {
    Object.assign(stubFor('10.0.0.2').reads, PLAYING_TRACK)
    Object.assign(stubFor('10.0.0.3').reads, { GetVolume: { CurrentVolume: 40 }, GetMute: { CurrentMute: true } })
    const state = await sonosClient.getState('living room')
    assert.equal(state.currentTrack.title, 'Song')
    assert.equal(state.volume, 40)
    assert.equal(state.mute, true)
    assert.ok(!stubFor('10.0.0.3').calls.some(([m]) => m === 'GetPositionInfo'))
  })

  test('an unknown room is a SpeakerNotFoundError', async () => {
    const original = speakerRegistry.resolveByRoom
    speakerRegistry.resolveByRoom = async () => null
    try {
      await assert.rejects(sonosClient.getState('Attic'), { name: 'SpeakerNotFoundError' })
    } finally {
      speakerRegistry.resolveByRoom = original
    }
  })
})

describe('controls', () => {
  test('transport goes to the coordinator, volume to the room itself', async () => {
    await sonosClient.pause('Living Room')
    await sonosClient.setVolume('Living Room', 30)
    await sonosClient.setGroupVolume('Living Room', 20)
    assert.deepEqual(stubFor('10.0.0.2').calls.map(([m]) => m), ['Pause', 'SetGroupVolume'])
    assert.deepEqual(stubFor('10.0.0.3').calls, [['SetVolume', { InstanceID: 0, Channel: 'Master', DesiredVolume: 30 }]])
  })

  test('shuffle keeps the repeat setting', async () => {
    stubFor('10.0.0.2').reads.GetTransportSettings = { PlayMode: 'REPEAT_ALL' }
    await sonosClient.shuffle('Kitchen', true)
    const set = stubFor('10.0.0.2').calls.find(([m]) => m === 'SetPlayMode')
    assert.deepEqual(set?.[1], { InstanceID: 0, NewPlayMode: 'SHUFFLE' })
  })

  test('join points the room at the target group coordinator', async () => {
    await sonosClient.joinGroup('Loo', 'Living Room')
    assert.deepEqual(stubFor('10.0.0.5').calls, [[
      'SetAVTransportURI', { InstanceID: 0, CurrentURI: 'x-rincon:RINCON_K', CurrentURIMetaData: '' },
    ]])
  })

  test('seek sends the position as H:MM:SS', async () => {
    await sonosClient.seek('Kitchen', 95)
    assert.deepEqual(stubFor('10.0.0.2').calls, [['Seek', { InstanceID: 0, Unit: 'REL_TIME', Target: '00:01:35' }]])
  })
})

describe('favourites', () => {
  const FAVOURITES = {
    Result: [
      {
        Title: 'RTÉ Radio 1', TrackUri: 'x-sonosapi-stream:s15060?sid=254&flags=8224&sn=0',
        ResMD: '<DIDL-Lite><item><upnp:class>object.item.audioItem.audioBroadcast</upnp:class></item></DIDL-Lite>',
      },
      {
        Title: 'Sunday Album', TrackUri: 'x-rincon-cpcontainer:1004206calbum',
        ResMD: '<DIDL-Lite><item><upnp:class>object.container.album.musicAlbum</upnp:class></item></DIDL-Lite>',
      },
    ],
    NumberReturned: 2, TotalMatches: 2, UpdateID: 1,
  }

  test('favourites carry their content class', async () => {
    stubFor('10.0.0.2').reads.BrowseParsed = FAVOURITES
    const favs = await sonosClient.getFavourites()
    assert.deepEqual(favs.map(f => f.contentClass), [
      'object.item.audioItem.audioBroadcast', 'object.container.album.musicAlbum',
    ])
    assert.equal((await sonosClient.getRadioStations()).length, 1)
  })

  test('a station plays directly, with its metadata escaped', async () => {
    stubFor('10.0.0.2').reads.BrowseParsed = FAVOURITES
    await sonosClient.playFavourite('Kitchen', 'rté radio 1')
    const calls = stubFor('10.0.0.2').calls.filter(([m]) => m !== 'BrowseParsed')
    assert.equal(calls[0][0], 'SetAVTransportURI')
    const input = calls[0][1] as { CurrentURI: string; CurrentURIMetaData: string }
    assert.equal(input.CurrentURI, 'x-sonosapi-stream:s15060?sid=254&flags=8224&sn=0')
    assert.match(input.CurrentURIMetaData, /^&lt;DIDL-Lite&gt;/)
    assert.equal(calls[1][0], 'Play')
  })

  test('an album replaces the queue and plays it', async () => {
    stubFor('10.0.0.2').reads.BrowseParsed = FAVOURITES
    await sonosClient.playFavourite('Living Room', 'Sunday Album')
    const calls = stubFor('10.0.0.2').calls.filter(([m]) => m !== 'BrowseParsed').map(([m, i]) => [m, (i as { CurrentURI?: string }).CurrentURI])
    assert.deepEqual(calls, [
      ['RemoveAllTracksFromQueue', undefined],
      ['AddURIToQueue', undefined],
      ['SetAVTransportURI', 'x-rincon-queue:RINCON_K#0'],
      ['Play', undefined],
    ])
  })

  test('an unknown favourite says so', async () => {
    stubFor('10.0.0.2').reads.BrowseParsed = FAVOURITES
    await assert.rejects(sonosClient.playFavourite('Kitchen', 'Nope'), /No Sonos favourite called "Nope"/)
  })
})

describe('queue and library', () => {
  test('the queue is read a page at a time until every item is in', async () => {
    const all = Array.from({ length: 700 }, (_, i) => ({ Title: `T${i}`, TrackUri: `x-file-cifs://nas/${i}.flac`, Duration: '0:02:00' }))
    stubFor('10.0.0.2').reads.BrowseParsed = (input: { StartingIndex: number; RequestedCount: number }) => ({
      Result: all.slice(input.StartingIndex, input.StartingIndex + input.RequestedCount),
      NumberReturned: 0, TotalMatches: all.length, UpdateID: 1,
    })
    const queue = await sonosClient.getQueue('Living Room')
    assert.equal(queue.length, 700)
    assert.equal(queue[699].title, 'T699')
    assert.equal(queue[0].duration, 120)
  })
})

describe('picking a queue track', () => {
  test('on the queue already, it only jumps to the track', async () => {
    stubFor('10.0.0.2').reads.GetMediaInfo = { CurrentURI: 'x-rincon-queue:RINCON_K#0' }
    await sonosClient.playQueueTrack('Living Room', 4)
    assert.deepEqual(stubFor('10.0.0.2').calls.map(([m]) => m), ['GetMediaInfo', 'Seek'])
    assert.deepEqual(stubFor('10.0.0.2').calls[1][1], { InstanceID: 0, Unit: 'TRACK_NR', Target: '4' })
  })

  test('while radio plays, it switches the group to its queue, jumps and plays', async () => {
    stubFor('10.0.0.5').reads.GetMediaInfo = { CurrentURI: 'x-sonosapi-stream:tunein%3a6702?sid=303&flags=8232&sn=10' }
    await sonosClient.playQueueTrack('Loo', 2)
    const calls = stubFor('10.0.0.5').calls.map(([m, i]) => [m, (i as { CurrentURI?: string; Target?: string }).CurrentURI ?? (i as { Target?: string }).Target])
    assert.deepEqual(calls, [
      ['GetMediaInfo', undefined],
      ['SetAVTransportURI', 'x-rincon-queue:RINCON_O#0'],
      ['Seek', '2'],
      ['Play', undefined],
    ])
  })
})

describe('spotify', () => {
  test("'now' inserts next, switches to the queue, jumps to it and plays", async () => {
    const stub = stubFor('10.0.0.2')
    stub.reads.ListAvailableServices = {}
    stub.reads.AddURIToQueue = { FirstTrackNumberEnqueued: 7, NumTracksAdded: 1, NewQueueLength: 9 }
    stub.reads.GetMediaInfo = { CurrentURI: 'x-sonosapi-stream:s1?sid=254', CurrentURIMetaData: '' }
    const original = sonosClient.getSpotifyService
    sonosClient.getSpotifyService = async () => ({ sid: 12, serviceType: 3079 })
    try {
      await sonosClient.playSpotifyUri('Living Room', 'spotify:track:abc', 'now')
    } finally {
      sonosClient.getSpotifyService = original
    }
    const calls = stub.calls
    assert.deepEqual(calls.map(([m]) => m), ['AddURIToQueue', 'GetMediaInfo', 'SetAVTransportURI', 'Seek', 'Play'])
    const add = calls[0][1] as { EnqueuedURI: string; EnqueuedURIMetaData: string; EnqueueAsNext: boolean }
    assert.equal(add.EnqueuedURI, 'x-sonos-spotify:spotify%3Atrack%3Aabc?sid=12&flags=32&sn=1')
    assert.match(add.EnqueuedURIMetaData, /SA_RINCON3079_X_#Svc3079-0-Token/)
    assert.doesNotMatch(add.EnqueuedURIMetaData, /<DIDL/)
    assert.equal(add.EnqueueAsNext, true)
    assert.deepEqual(calls[3][1], { InstanceID: 0, Unit: 'TRACK_NR', Target: '7' })
  })

  test("'queue' appends and does nothing else", async () => {
    const stub = stubFor('10.0.0.2')
    stub.reads.AddURIToQueue = { FirstTrackNumberEnqueued: 9 }
    const original = sonosClient.getSpotifyService
    sonosClient.getSpotifyService = async () => ({ sid: 12, serviceType: 3079 })
    try {
      await sonosClient.playSpotifyUri('Kitchen', 'spotify:album:xyz', 'queue')
    } finally {
      sonosClient.getSpotifyService = original
    }
    assert.deepEqual(stub.calls.map(([m]) => m), ['AddURIToQueue'])
    assert.equal((stub.calls[0][1] as { EnqueueAsNext: boolean }).EnqueueAsNext, false)
  })
})
