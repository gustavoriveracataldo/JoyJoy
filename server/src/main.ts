import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createApp } from './app.ts'
import { readConfig } from './config.ts'
import { openDb } from './db.ts'
import { serve, sqliteFile } from './node.ts'

const env = process.env
const config = readConfig(env)
const webDir = resolve(env.WEB_DIR ?? '../web/dist')
const dataDir = resolve(env.DATA_DIR ?? './data')
const port = Number(env.PORT ?? 8787)

mkdirSync(dataDir, { recursive: true })
const app = createApp(openDb(sqliteFile(join(dataDir, 'joyjoy.db'))), config)
const { server, close } = serve(app, { webDir: existsSync(webDir) ? webDir : undefined, trustProxy: env.TRUST_PROXY === '1' })
server.listen(port, env.BIND ?? '127.0.0.1', () => {
  console.log(`JoyJoy en http://localhost:${port}  (repetidor: ${config.turnKey || config.turnSecret ? 'sí' : 'no'})`)
})
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => void close().then(() => process.exit(0)))
