import { sonosClient } from './sonos-client.js'
import { withSpeakerByRoom } from './speaker-registry.js'
import { classifySourceUri } from './source-uri.js'
import { buildSpotifyQueueUri, buildSpotifyDidlMetadata } from './spotify-didl.js'

export type QueueMode = 'append' | 'next'

/**
 * Insert a Spotify URI immediately after the current track.
 *
 * Sends EnqueueAsNext=1 with DesiredFirstTrackNumberEnqueued=0 and the
 * SA_RINCON DIDL metadata built here, so the speaker resolves the position
 * itself. An explicit position computed from cached playback state goes
 * stale — on 2026-06-10 a grouped speaker rejected 4 of 8 fairylist inserts
 * with UPnP 500s that way. withSpeakerByRoom resolves group members to their
 * coordinator's IP. Throws when Spotify is not linked to the household.
 */
export async function playSpotifyNext(speaker: string, spotifyUri: string): Promise<void> {
  await withSpeakerByRoom(speaker, async ({ ip }) => {
    const service = await sonosClient.getSpotifyService(ip)
    await sonosClient.playNextSOAP(
      ip,
      buildSpotifyQueueUri(spotifyUri, service.sid),
      buildSpotifyDidlMetadata(spotifyUri, service.serviceType),
    )
  })
}

export interface QueueItemOutcome {
  /** Number of tracks actually queued (containers expand to many). */
  queued: number
  /** Set when the item could not be queued; human-readable reason. */
  skippedReason?: string
}

/**
 * Queue a single URI on a speaker, dispatching on source:
 * - Spotify URIs (canonical or Sonos-encoded): 'append' adds to the end of
 *   the queue (no position to go stale); 'next' goes through playSpotifyNext
 *   above. Both send the SA_RINCON DIDL metadata built in-house.
 * - NAS container ids (A:…, SQ:…) are expanded to their tracks and queued via
 *   SOAP. In 'next' mode the tracks are inserted in reverse so they land in
 *   album order right after the current track.
 * - Radio streams can't live in the queue — skipped with a reason.
 * - NAS files (and unknown shapes) go through the direct SOAP path.
 *
 * Callers queueing a LIST of items with mode 'next' must iterate the list in
 * reverse: every 'next' insert lands immediately after the current track, so
 * reversed insertion preserves list order.
 */
export async function queueItemOnSpeaker(
  speaker: string,
  uri: string,
  mode: QueueMode,
): Promise<QueueItemOutcome> {
  const { kind, normalizedUri } = classifySourceUri(uri)

  if (kind === 'radio') {
    return { queued: 0, skippedReason: "Radio stations can't be added to the queue" }
  }

  if (kind === 'spotify') {
    if (mode === 'next') await playSpotifyNext(speaker, normalizedUri)
    else await sonosClient.playSpotifyUri(speaker, normalizedUri, 'queue')
    return { queued: 1 }
  }

  if (kind === 'nas-container') {
    const tracks = await sonosClient.getGenreAlbumTracks(normalizedUri)
    if (tracks.length === 0) {
      return { queued: 0, skippedReason: 'No tracks found in this container' }
    }
    const ordered = mode === 'next' ? [...tracks].reverse() : tracks
    let queued = 0
    await withSpeakerByRoom(speaker, async ({ ip }) => {
      for (const track of ordered) {
        try {
          if (mode === 'next') await sonosClient.playNextSOAP(ip, track.uri)
          else await sonosClient.addToQueueSOAP(ip, track.uri)
          queued++
        } catch (err) {
          console.error(`[sonos-queue] container track "${track.title}" failed: ${err instanceof Error ? err.message : err}`)
        }
      }
    })
    if (queued === 0) return { queued: 0, skippedReason: 'Could not queue any tracks from this container' }
    return { queued }
  }

  // nas-file / unknown — direct SOAP
  await withSpeakerByRoom(speaker, ({ ip }) =>
    mode === 'next' ? sonosClient.playNextSOAP(ip, normalizedUri) : sonosClient.addToQueueSOAP(ip, normalizedUri),
  )
  return { queued: 1 }
}
