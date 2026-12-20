# Spotify -> Sonos Playback: Findings & Implementation

## Summary

Spotify playback through Sonos requires URI format translation. Raw Spotify URIs (`spotify:track:...`) cannot be passed directly to Sonos's `SetAVTransportURI` or `AddURIToQueue` — Sonos requires a proprietary URI format and SA_RINCON metadata. The server builds both itself (`server/src/lib/spotify-didl.ts`) and sends them to the group's coordinator through `@svrooij/sonos`.

## How It Works

`sonosClient.playSpotifyUri(speaker, uri, action)` (`server/src/lib/sonos-client.ts`) sends `AddURIToQueue` to the room's group coordinator, with `DesiredFirstTrackNumberEnqueued=0`:

| Action | Behaviour |
|--------|-----------|
| `now`  | Inserts after the current track (`EnqueueAsNext=1`), switches the group to its queue if it was playing something else, seeks to the track number the speaker reports (`FirstTrackNumberEnqueued`) and plays |
| `next` | Inserts after the current track (`EnqueueAsNext=1`) without seeking |
| `queue` | Appends to the end of the queue (`EnqueueAsNext=0`) |

### Why no position is ever sent

An insert position computed from **cached state** (`trackNo + 1`) goes
stale. Observed 2026-06-10 with a speaker grouped under another room's
coordinator: the speaker rejected AddURIToQueue with a UPnP 500 until the
cache caught up (4 of 8 fairylist tracks were dropped that way, through
node-sonos-http-api's spotify action, which home-fairy no longer uses).
With `DesiredFirstTrackNumberEnqueued=0` the speaker resolves "after the
current track" or "at the end" itself.

`playSpotifyNext()` in `server/src/lib/sonos-queue.ts` does the same as
`next` through the direct-SOAP helper, with the speaker registry's DHCP
recovery. The Spotify service id is read once per process from a read-only
`ListAvailableServices` call (`sonosClient.getSpotifyService`). If that
lookup fails (e.g. Spotify unlinked), the request fails with that reason;
there is no other way to play Spotify on the speakers.

### URI Translation

`spotify-didl.ts` translates Spotify URIs as follows:

| Spotify URI type | Sonos URI format |
|-----------------|-----------------|
| `spotify:track:<id>` | `x-sonos-spotify:spotify%3Atrack%3A<id>?sid=<serviceId>&flags=32&sn=1` |
| `spotify:playlist:<id>` | `x-rincon-cpcontainer:0006206cspotify%3Aplaylist%3A<id>` |
| `spotify:album:<id>` | `x-rincon-cpcontainer:0006206cspotify%3Aalbum%3A<id>` |

The service ID (`sid`) is the Spotify entry in the household's `ListAvailableServices` answer.

DIDL-Lite metadata is also generated using `SA_RINCON{serviceType}_X_#Svc{serviceType}-0-Token`.

## Requirements

- **Spotify Premium** is required for Spotify Connect playback through Sonos.
- The user's Spotify account must be **linked in the Sonos app** (Settings > Services & Voice > Music & Content > Spotify).
- The Sonos system must have a valid Spotify service ID registered (auto-detected from the linked account).

## What Does NOT Work

- Passing raw `spotify:track:...` URIs to `setAVTransportURI` — Sonos rejects them.
- Passing raw URIs to generic `addtoqueue`/`playnext` endpoints — same issue.
- Sonos Favourites-based Spotify playback uses a different metadata path (already handled by `playFavourite`).

## Implementation

### Server

- `sonosClient.playSpotifyUri(speaker, uri, action)` in `sonos-client.ts`:
  Sends `AddURIToQueue` (and, for `now`, the queue switch, seek and play) to the group's coordinator, as above.

- `POST /sonos/play-spotify/:speaker` in `sonos.ts`:
  Accepts `{ uri: string, action?: 'now' | 'queue' | 'next' }`, validates URI prefix, calls `playSpotifyUri`.

- `POST /sonos/test-spotify-playback/:speaker` (dev only, `NODE_ENV !== 'production'`):
  Diagnostic endpoint — plays a URI, waits 2s, returns playback state to confirm success/failure.

### Client

- `api.sonos.playSpotify(speaker, uri, action?)` in `client/src/lib/api.ts`:
  Posts to `/sonos/play-spotify/:speaker`.

- `SpotifyBrowseView.tsx` -> `SpotifyTrackRow`:
  Uses `api.sonos.playSpotify(speaker, track.uri, 'queue')` and `api.sonos.playSpotify(speaker, track.uri, 'next')` instead of the generic `addToQueue`/`playNext` endpoints.

## Testing

### Manual test via curl (dev only)

```bash
# Test track playback
curl -X POST http://localhost:3001/api/sonos/test-spotify-playback/Living%20Room \
  -H 'Content-Type: application/json' \
  -d '{"uri":"spotify:track:4iV5W9uYEdYUVa79Axb7Rh"}'

# Expected: { "played": true, "playbackState": "PLAYING", "currentTrack": {...} }

# Test playlist
curl -X POST http://localhost:3001/api/sonos/play-spotify/Living%20Room \
  -H 'Content-Type: application/json' \
  -d '{"uri":"spotify:playlist:37i9dQZF1DXcBWIGoYBM5M","action":"now"}'
```

### UI testing

1. Navigate to Sonos > Browse > Spotify tab
2. Browse to a playlist, tap the "Play Next" button on a track
3. Verify the track appears in the Sonos queue and begins playback
4. Tap the "Add to Queue" button on another track
5. Verify it appends to the queue without interrupting current playback

## Limitations

- Spotify Connect device targeting is not needed — playback goes through the Sonos SMAPI integration, not the Spotify Connect API.
- Token expiry: if the Spotify account is unlinked in the Sonos app, the service ID cannot be resolved. The error ("Spotify is not registered with this Sonos household") surfaces from `/api/sonos/play-spotify/:speaker`.
- The service ID is cached for the life of the server process: relinking Spotify in the Sonos app needs a server restart.
