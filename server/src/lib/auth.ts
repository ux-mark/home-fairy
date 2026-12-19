import { betterAuth } from 'better-auth'
import { admin } from 'better-auth/plugins/admin'
import Database from 'better-sqlite3'
import { getServerLanBaseUrl } from './server-url.js'
import { sameOriginOf } from './dev-setup.js'

const dbPath = process.env.FAIRY_DB_PATH || './data/thefairies.sqlite'

const port = Number(process.env.PORT) || 3001
const lanBaseUrl = getServerLanBaseUrl()
const IS_PRODUCTION = process.env.NODE_ENV === 'production'

const knownOrigins = [
  ...(lanBaseUrl ? [lanBaseUrl] : []),
  'http://home.thefairies.ie',
  'https://home.thefairies.ie',
  `http://127.0.0.1:${port}`,
  `http://localhost:${port}`,
]

export const auth = betterAuth({
  database: new Database(dbPath),
  basePath: '/api/auth',
  baseURL: process.env.BETTER_AUTH_URL,
  // Production trusts only the addresses above. A dev server is opened at
  // whatever address its environment gives it (https://<env>.fairy:<port>),
  // so in dev the page's own origin is trusted too: see sameOriginOf.
  trustedOrigins: IS_PRODUCTION
    ? knownOrigins
    : (request) => [...knownOrigins, request ? sameOriginOf(request.headers) : null],
  emailAndPassword: {
    enabled: true,
    disableSignUp: true,
    minPasswordLength: 8,
  },
  session: {
    expiresIn: 60 * 60 * 24 * 30, // 30 days
    updateAge: 60 * 60 * 24,       // refresh session token daily
    cookieCache: {
      enabled: true,
      maxAge: 300, // 5 minutes
    },
  },
  advanced: {
    crossSubDomainCookies: {
      enabled: false,
    },
    defaultCookieAttributes: {
      sameSite: 'lax',
      secure: false,   // served behind nginx on HTTP internally
      httpOnly: true,
    },
  },
  plugins: [
    admin(),
  ],
})
