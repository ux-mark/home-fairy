/**
 * dev-setup — what a development server needs that production does not.
 *
 * Production runs one Node process that serves the built client from
 * `client/dist` and the API on one port; its sign-in tables were made once,
 * by hand, with `npx auth migrate`. A development server, started by Code
 * Fairy on whatever port it was given and often on a brand-new database,
 * gets the same shape here:
 *
 *   - the client, served by Vite in middleware mode on the same HTTP server
 *     as the API, so the one port Code Fairy hands out is the whole app;
 *   - the Better Auth tables, created or brought up to date at start;
 *   - a dev admin to sign in with, made only when there are no users at all;
 *   - sign-in accepted from the address the page was opened at, so the
 *     preview link (https://<env>.fairy:<port>) works.
 *
 * Nothing here runs in production (NODE_ENV=production).
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Server } from 'node:http'
import type { Express } from 'express'
import type Database from 'better-sqlite3'
import { getMigrations } from 'better-auth/db/migration'
import type { BetterAuthOptions } from 'better-auth'

/** Dev-only default sign-in, documented in .specs/PROJECT_SPEC.md. */
export const DEV_ADMIN_DEFAULTS = {
  email: 'dev@home-fairy.test',
  password: 'fairy-dev-password',
  name: 'Dev Admin',
} as const

export interface DevAdmin {
  email: string
  password: string
  name: string
}

/** The dev admin's sign-in: server/.env's DEV_ADMIN_* where set, else the defaults. */
export function devAdminFromEnv(env: NodeJS.ProcessEnv = process.env): DevAdmin {
  return {
    email: env.DEV_ADMIN_EMAIL?.trim() || DEV_ADMIN_DEFAULTS.email,
    password: env.DEV_ADMIN_PASSWORD || DEV_ADMIN_DEFAULTS.password,
    name: env.DEV_ADMIN_NAME?.trim() || DEV_ADMIN_DEFAULTS.name,
  }
}

/**
 * The page's own origin, when the request came from it: the Origin header
 * names the same host the request was sent to (Host, or X-Forwarded-Host
 * behind a proxy). A same-origin request is never a cross-site forgery, so
 * trusting it is safe; any other origin gets null.
 */
export function sameOriginOf(headers: Headers): string | null {
  const origin = headers.get('origin')
  if (!origin) return null
  let originHost: string
  try {
    originHost = new URL(origin).host
  } catch {
    return null
  }
  const hosts = [headers.get('x-forwarded-host'), headers.get('host')]
    .flatMap((h) => (h ? h.split(',').map((s) => s.trim()) : []))
  return hosts.includes(originHost) ? origin : null
}

/** Creates any Better Auth table or column the database lacks. Returns the tables it made. */
export async function ensureAuthTables(options: BetterAuthOptions): Promise<string[]> {
  const { toBeCreated, toBeAdded, runMigrations } = await getMigrations(options)
  if (toBeCreated.length === 0 && toBeAdded.length === 0) return []
  await runMigrations()
  return toBeCreated.map((t) => t.table)
}

interface CreatesUsers {
  api: {
    createUser: (args: {
      body: { email: string; password: string; name: string; role: 'admin' }
    }) => Promise<unknown>
  }
}

/**
 * Makes the dev admin when the database has no users at all; a database
 * with anyone in it (a copy of production, or a dev who made their own) is
 * left alone. Returns the email it made, or null.
 */
export async function ensureDevAdmin(
  sqlite: Database.Database,
  authApi: CreatesUsers,
  admin: DevAdmin = devAdminFromEnv(),
): Promise<string | null> {
  const row = sqlite.prepare('SELECT COUNT(*) AS n FROM "user"').get() as { n: number }
  if (row.n > 0) return null
  await authApi.api.createUser({
    body: { email: admin.email, password: admin.password, name: admin.name, role: 'admin' },
  })
  return admin.email
}

interface ViteDevServer {
  middlewares: Parameters<Express['use']>[0]
  close: () => Promise<void>
}

/**
 * Serves the client through Vite (hot reload included) from this server, on
 * its port. Vite comes from the client's own node_modules, with the
 * client's vite.config.ts and its plugins; the HMR socket shares the HTTP
 * server alongside Socket.io.
 */
export async function attachViteDev(app: Express, httpServer: Server, clientDir: string): Promise<ViteDevServer> {
  const vitePkgPath = path.join(clientDir, 'node_modules', 'vite', 'package.json')
  const vitePkg = JSON.parse(fs.readFileSync(vitePkgPath, 'utf-8')) as {
    exports: { '.': { import?: string } | string }
  }
  const entry = typeof vitePkg.exports['.'] === 'string'
    ? vitePkg.exports['.']
    : vitePkg.exports['.'].import
  if (!entry) throw new Error(`Cannot find Vite's entry in ${vitePkgPath}`)
  const vite = (await import(pathToFileURL(path.join(path.dirname(vitePkgPath), entry)).href)) as {
    createServer: (config: Record<string, unknown>) => Promise<ViteDevServer>
  }

  const server = await vite.createServer({
    root: clientDir,
    configFile: path.join(clientDir, 'vite.config.ts'),
    appType: 'spa',
    server: {
      middlewareMode: true,
      ws: { server: httpServer },
      // Added to the config's own list: the preview address on the owner's Mac.
      allowedHosts: ['.fairy'],
    },
  })
  app.use(server.middlewares)
  return server
}
