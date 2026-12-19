/**
 * Unit tests for the MTA client's feed decoding. They build a GTFS-RT feed
 * with the same bindings the client decodes with, so a gtfs-realtime-bindings
 * upgrade that changes the import shape, the decoder or how 64-bit times come
 * back (Long object or number) fails here rather than on the subway card.
 */

import { test, describe, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import axios from 'axios'
import GtfsRealtimeBindings from 'gtfs-realtime-bindings'

import { mtaClient } from '../lib/mta-client.js'

const { FeedMessage } = GtfsRealtimeBindings.transit_realtime

function feedBytes(now: number): Uint8Array {
  const message = FeedMessage.fromObject({
    header: { gtfsRealtimeVersion: '2.0', timestamp: now },
    entity: [
      {
        id: 'trip-1',
        tripUpdate: {
          trip: { tripId: 't1', routeId: '1' },
          stopTimeUpdate: [
            { stopId: '120N', arrival: { time: now + 5 * 60 } },
            { stopId: '120S', departure: { time: now + 9 * 60 } },
            { stopId: '121S', arrival: { time: now + 4 * 60 } },
          ],
        },
      },
      {
        id: 'trip-2',
        tripUpdate: {
          trip: { tripId: 't2', routeId: '2' },
          stopTimeUpdate: [
            { stopId: '120S', arrival: { time: now + 2 * 60 } },
            { stopId: '120N', arrival: { time: now - 60 } },
            { stopId: '120N', arrival: { time: now + 45 * 60 } },
          ],
        },
      },
    ],
  })
  return FeedMessage.encode(message).finish()
}

function serveFeed(bytes: Uint8Array) {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  mock.method(axios, 'get', async () => ({ data: buffer }))
}

describe('mtaClient.getArrivals', () => {
  afterEach(() => mock.restoreAll())

  test('decodes the feed and returns upcoming arrivals at the station, soonest first', async () => {
    const now = Math.floor(Date.now() / 1000)
    serveFeed(feedBytes(now))

    const arrivals = await mtaClient.getArrivals('120', 'both', '123456S', 30)

    assert.deepEqual(
      arrivals.map(a => [a.routeId, a.stopId, a.direction, a.minutesAway]),
      [
        ['2', '120S', 'S', 2],
        ['1', '120N', 'N', 5],
        ['1', '120S', 'S', 9],
      ],
    )
    for (const a of arrivals) assert.equal(typeof a.arrivalTime, 'number')
  })

  test('filters by direction and route', async () => {
    const now = Math.floor(Date.now() / 1000)
    serveFeed(feedBytes(now))

    const south = await mtaClient.getArrivals('120', 'S', '123456S', 30)
    assert.deepEqual(south.map(a => a.routeId), ['2', '1'])

    serveFeed(feedBytes(now))
    const onlyOne = await mtaClient.getArrivals('120', 'both', '123456S', 30, ['1'])
    assert.deepEqual(onlyOne.map(a => a.stopId), ['120N', '120S'])
  })
})
