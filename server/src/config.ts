// Opciones del servidor, por variables de entorno. Las mismas en un PC y en Cloudflare.

export interface Config {
  stunUrls: string[]
  /** Repetidor propio (coturn), con su clave compartida. */
  turnUrls: string[]
  turnSecret?: string
  /** Repetidor de Cloudflare. */
  turnKey?: { id: string; token: string; api: string }
  /** Se puede crear una cuenta con usuario y contraseña. */
  registrationOpen: boolean
}

export function readConfig(env: Record<string, unknown>): Config {
  const text = (name: string) => (typeof env[name] === 'string' ? (env[name] as string).trim() : '')
  const list = (name: string, dflt = '') => (typeof env[name] === 'string' ? text(name) : dflt).split(',').map((s) => s.trim()).filter(Boolean)
  const all = <T extends Record<string, string>>(o: T) => (Object.values(o).every(Boolean) ? o : undefined)
  return {
    stunUrls: list('STUN_URLS', 'stun:stun.cloudflare.com:3478,stun:stun.l.google.com:19302'),
    turnUrls: list('TURN_URLS'),
    turnSecret: text('TURN_SECRET') || undefined,
    turnKey: all({ id: text('TURN_KEY_ID'), token: text('TURN_KEY_TOKEN'), api: text('TURN_API') || 'https://rtc.live.cloudflare.com' }),
    registrationOpen: text('REGISTRATION') !== 'closed',
  }
}
