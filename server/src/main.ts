import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { createApp } from './app.ts'
import { openDb } from './db.ts'
import type { Config } from './types.ts'

const env = process.env
const list = (v: string | undefined, dflt = '') => (v ?? dflt).split(',').map((s) => s.trim()).filter(Boolean)
const webDir = resolve(env.WEB_DIR ?? '../web/dist')

const config: Config = {
  port: Number(env.PORT ?? 8787),
  databaseUrl: env.DATABASE_URL || undefined,
  dataDir: resolve(env.DATA_DIR ?? './data'),
  webDir: existsSync(webDir) ? webDir : undefined,
  stunUrls: list(env.STUN_URLS, 'stun:stun.cloudflare.com:3478,stun:stun.l.google.com:19302'),
  turnUrls: list(env.TURN_URLS),
  turnSecret: env.TURN_SECRET || undefined,
  trustProxy: env.TRUST_PROXY === '1',
  registrationOpen: env.REGISTRATION !== 'closed',
}

const db = await openDb({ url: config.databaseUrl, dir: config.dataDir })
const app = createApp(db, config)
app.server.listen(config.port, env.BIND ?? '127.0.0.1', () => {
  console.log(`JoyJoy en http://localhost:${config.port}  (base: ${config.databaseUrl ? 'PostgreSQL' : 'PGlite'}, TURN: ${config.turnUrls.length ? 'sí' : 'no'})`)
})
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => void app.close().then(() => process.exit(0)))
