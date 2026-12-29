// Tipos compartidos con la interfaz: este archivo no debe depender de Node.

export interface IceServer { urls: string[]; username?: string; credential?: string }

export interface Perms { audio: boolean; gamepad: boolean; keyboard: boolean; mouse: boolean }
export const DEFAULT_PERMS: Perms = { audio: true, gamepad: true, keyboard: false, mouse: false }
export const FULL_PERMS: Perms = { audio: true, gamepad: true, keyboard: true, mouse: true }

/** Lo que se le permite a un amigo. Con `auto` entra sin pedir aprobación. */
export interface Access { perms: Perms; auto: boolean }
export const DEFAULT_ACCESS: Access = { perms: DEFAULT_PERMS, auto: false }

export interface HostSettings { fps: number; maxKbps: number; maxHeight: number }
export const DEFAULT_SETTINGS: HostSettings = { fps: 60, maxKbps: 20_000, maxHeight: 0 }

export interface Identity { key: string; name: string; userId?: string }
export type ShareState = 'off' | 'starting' | 'on'
export type Platform = 'linux' | 'windows'
export const PLATFORMS: readonly Platform[] = ['linux', 'windows']

export interface PeerView { id: string; name: string; status: 'pending' | 'connecting' | 'connected'; perms: Perms; slots: number[]; userId?: string }
export interface HostView {
  id: string; name: string; online: boolean; platform?: Platform; share: ShareState; error?: string
  /** Por qué ese PC no puede recibir mandos, si no puede. */
  padProblem?: string
  video?: string; settings: HostSettings; peers: PeerView[]; invites: { code: string; expiresAt: string }[]
}
export interface FriendView {
  id: string; username: string; name: string; online: boolean
  /** Lo que yo le permito en mis PC. */
  access: Access
  hosts: { id: string; name: string; platform?: Platform; busy: boolean }[]
}
export interface StateView {
  me: { id: string; username: string; name: string }
  hosts: HostView[]
  friends: FriendView[]
  requests: { id: string; username: string; name: string; incoming: boolean }[]
}

export interface Config {
  port: number
  databaseUrl?: string
  dataDir?: string
  webDir?: string
  stunUrls: string[]
  turnUrls: string[]
  turnSecret?: string
  trustProxy: boolean
  registrationOpen: boolean
}

const clamp = (v: unknown, lo: number, hi: number, dflt: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : dflt

/** Nunca se confía en la forma de lo que llega por la red. */
export function cleanPerms(v: unknown, dflt: Perms = DEFAULT_PERMS): Perms {
  const o = (v ?? {}) as Record<string, unknown>
  const pick = (k: keyof Perms) => (typeof o[k] === 'boolean' ? (o[k] as boolean) : dflt[k])
  return { audio: pick('audio'), gamepad: pick('gamepad'), keyboard: pick('keyboard'), mouse: pick('mouse') }
}
export function cleanSettings(v: unknown, base: HostSettings = DEFAULT_SETTINGS): HostSettings {
  const o = (v ?? {}) as Record<string, unknown>
  return {
    fps: clamp(o.fps, 30, 144, base.fps),
    maxKbps: clamp(o.maxKbps, 2_000, 80_000, base.maxKbps),
    maxHeight: clamp(o.maxHeight, 0, 4320, base.maxHeight),
  }
}
export function cleanName(v: unknown, max = 32): string {
  return typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, max) : ''
}
