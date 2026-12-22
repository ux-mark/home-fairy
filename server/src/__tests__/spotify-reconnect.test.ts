/**
 * Spotify sign-in that Spotify has refused: the status says so, the
 * replacement refresh token is kept, and the sign-in round trip brings the
 * owner back to the page he started from.
 */

import { test, describe, before, beforeEach, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import axios, { AxiosError, AxiosHeaders } from 'axios'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotify-reconnect-test-'))
process.env.FAIRY_DB_PATH = path.join(tmpDir, 'test.sqlite')

const { initDb, db } = await import('../db/index.js')
const store = await import('../lib/settings-store.js')
const { spotifyClient, safeReturnPath, SpotifyApiError } = await import('../lib/spotify-client.js')
const { default: spotifyRouter, withSpotifyOutcome } = await import('../routes/spotify.js')

const app = express()
app.use('/api/spotify', spotifyRouter)
let server: http.Server
let baseUrl: string

/** GET without following redirects; returns the status and Location. */
function get(pathname: string): Promise<{ status: number; location: string | undefined }> {
  return new Promise((resolve, reject) => {
    http.get(new URL(pathname, baseUrl), res => {
      res.resume()
      resolve({ status: res.statusCode ?? 0, location: res.headers.location })
    }).on('error', reject)
  })
}

function spotifyRefusal(status: number, error: string): AxiosError {
  const headers = new AxiosHeaders()
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', { headers }, null, {
    status, statusText: '', headers: {}, config: { headers }, data: { error, error_description: 'Refresh token revoked' },
  })
}

function saveTokens(expiresAt: number): void {
  db.prepare('DELETE FROM spotify_tokens').run()
  db.prepare(`
    INSERT INTO spotify_tokens (id, access_token, refresh_token, expires_at, scope, updated_at)
    VALUES (1, 'old-access', 'old-refresh', ?, 'playlist-modify-public', datetime('now'))
  `).run(expiresAt)
}

before(async () => {
  initDb()
  store.hydrate()
  store.setSetting('spotify.clientId', 'test-client')
  store.setSetting('spotify.clientSecret', 'test-secret')
  await new Promise<void>(resolve => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      resolve()
    })
  })
})

after(() => {
  server.close()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

beforeEach(() => {
  mock.restoreAll()
  saveTokens(0) // expired, so every call renews first
})

describe('a refused Spotify sign-in', () => {
  test('status says Spotify needs a fresh sign-in', async () => {
    mock.method(axios, 'post', async () => { throw spotifyRefusal(400, 'invalid_grant') })
    mock.method(console, 'warn', () => {})
    const status = await spotifyClient.getStatus()
    assert.deepEqual(status, { connected: true, configured: true, needs_reconnect: true })
  })

  test('a call that needs Spotify fails with the reconnect code', async () => {
    mock.method(axios, 'post', async () => { throw spotifyRefusal(400, 'invalid_grant') })
    mock.method(console, 'warn', () => {})
    await assert.rejects(spotifyClient.getPlaylists(), (err: unknown) =>
      err instanceof SpotifyApiError && err.code === 'reconnect' && err.status === 409)
  })

  test('the reason Spotify gave is logged', async () => {
    mock.method(axios, 'post', async () => { throw spotifyRefusal(400, 'invalid_grant') })
    const warn = mock.method(console, 'warn', () => {})
    await spotifyClient.getStatus()
    const line = String(warn.mock.calls[0]?.arguments[0])
    assert.match(line, /invalid_grant/)
    assert.match(line, /Refresh token revoked/)
  })

  test('another failure is not mistaken for a refused sign-in', async () => {
    mock.method(axios, 'post', async () => { throw spotifyRefusal(503, 'server_error') })
    mock.method(console, 'warn', () => {})
    const status = await spotifyClient.getStatus()
    assert.equal(status.needs_reconnect, undefined)
  })
})

describe('renewing the sign-in', () => {
  test('keeps the replacement refresh token Spotify sends', async () => {
    mock.method(axios, 'post', async () => ({
      data: { access_token: 'new-access', expires_in: 3600, refresh_token: 'new-refresh' },
    }))
    await (spotifyClient as unknown as { getAccessToken(): Promise<string> }).getAccessToken()
    const row = db.prepare('SELECT access_token, refresh_token FROM spotify_tokens').get() as { access_token: string; refresh_token: string }
    assert.deepEqual(row, { access_token: 'new-access', refresh_token: 'new-refresh' })
  })

  test('keeps the old refresh token when Spotify sends none', async () => {
    mock.method(axios, 'post', async () => ({ data: { access_token: 'new-access', expires_in: 3600 } }))
    await (spotifyClient as unknown as { getAccessToken(): Promise<string> }).getAccessToken()
    const row = db.prepare('SELECT refresh_token FROM spotify_tokens').get() as { refresh_token: string }
    assert.equal(row.refresh_token, 'old-refresh')
  })
})

describe('signing in again brings the owner back', () => {
  async function startSignIn(returnTo?: string): Promise<string> {
    const res = await get('/api/spotify/auth' + (returnTo ? `?return=${encodeURIComponent(returnTo)}` : ''))
    assert.equal(res.status, 302)
    const url = new URL(res.location!)
    assert.equal(url.host, 'accounts.spotify.com')
    const state = url.searchParams.get('state')
    assert.ok(state)
    return state
  }

  test('to the page he started from, with the outcome', async () => {
    const state = await startSignIn('/sonos?tab=browse')
    mock.method(axios, 'post', async () => ({
      data: { access_token: 'a', refresh_token: 'r', expires_in: 3600, scope: 'x' },
    }))
    const res = await get(`/api/spotify/callback?code=abc&state=${state}`)
    assert.equal(res.location, '/sonos?tab=browse&spotify=connected')
  })

  test('says cancelled when he pressed Cancel on Spotify', async () => {
    const state = await startSignIn('/sonos')
    const res = await get(`/api/spotify/callback?error=access_denied&state=${state}`)
    assert.equal(res.location, '/sonos?spotify=cancelled')
  })

  test('says failed when Spotify will not swap the code', async () => {
    const state = await startSignIn('/sonos')
    mock.method(axios, 'post', async () => { throw spotifyRefusal(400, 'invalid_grant') })
    mock.method(console, 'warn', () => {})
    const res = await get(`/api/spotify/callback?code=abc&state=${state}`)
    assert.equal(res.location, '/sonos?spotify=failed')
  })

  test('a state is good once, and an unknown one goes to Settings', async () => {
    const state = await startSignIn('/sonos')
    await get(`/api/spotify/callback?error=access_denied&state=${state}`)
    const again = await get(`/api/spotify/callback?code=abc&state=${state}`)
    assert.equal(again.location, '/settings?spotify=failed')
  })

  test('with no return path, Settings', async () => {
    const state = await startSignIn()
    const res = await get(`/api/spotify/callback?error=access_denied&state=${state}`)
    assert.equal(res.location, '/settings?spotify=cancelled')
  })

  test('never to another site', async () => {
    const state = await startSignIn('//evil.example/x')
    const res = await get(`/api/spotify/callback?error=access_denied&state=${state}`)
    assert.equal(res.location, '/settings?spotify=cancelled')
  })
})

describe('safeReturnPath', () => {
  test('accepts a path in the app', () => {
    assert.equal(safeReturnPath('/sonos?x=1#y'), '/sonos?x=1#y')
  })
  test('refuses other sites, API paths and non-strings', () => {
    for (const bad of ['//evil.example', '/\\evil.example', 'https://evil.example', '/api/spotify/auth', '', 3, undefined]) {
      assert.equal(safeReturnPath(bad), null, String(bad))
    }
  })
})

describe('withSpotifyOutcome', () => {
  test('replaces an earlier outcome and keeps the hash', () => {
    assert.equal(withSpotifyOutcome('/sonos?spotify=failed&a=1#top', 'connected'), '/sonos?spotify=connected&a=1#top')
  })
})
