// Tipos compartidos con la interfaz: este archivo no debe depender de Node.

export interface IceServer { urls: string[]; username?: string; credential?: string }

export interface Perms { audio: boolean; gamepad: boolean; keyboard: boolean; mouse: boolean }
export const DEFAULT_PERMS: Perms = { audio: true, gamepad: true, keyboard: false, mouse: false }
export const FULL_PERMS: Perms = { audio: true, gamepad: true, keyboard: true, mouse: true }

/** Lo que alguien está usando en este momento y sí llega al PC que comparte. */
export type Active = Omit<Perms, 'audio'>

/** Lo que se le permite a un amigo. Con `auto` entra sin pedir aprobación. */
export interface Access { perms: Perms; auto: boolean }
export const DEFAULT_ACCESS: Access = { perms: DEFAULT_PERMS, auto: false }

export type Codec = 'h264' | 'h265' | 'av1'
export const CODECS: readonly Codec[] = ['h264', 'h265', 'av1']

/** Botones de la combinación, por su bit (ver `input::combo` en native/src/input/pads.rs). */
export const COMBO_BUTTONS = {
  LB: 1 << 4, RB: 1 << 5, LT: 1 << 16, RT: 1 << 17, Select: 1 << 8, Start: 1 << 9, Guía: 1 << 6, L3: 1 << 10, R3: 1 << 11,
  A: 1, B: 1 << 1, X: 1 << 2, Y: 1 << 3, Arriba: 1 << 12, Abajo: 1 << 13, Izquierda: 1 << 14, Derecha: 1 << 15,
} as const
const COMBO_MASK = Object.values(COMBO_BUTTONS).reduce((a: number, b) => a | b, 0)

export interface HostSettings {
  fps: number; maxKbps: number; maxHeight: number
  /** Formato preferido; quien no pueda recibirlo recibe H.264. */
  codec: Codec
  /** Botones que abren la pantalla de puestos. */
  combo: number
  /** El mando de quien está en el PC también cambia de puesto (solo Linux). */
  ownPad: boolean
  /** Compartir apenas se abre la app en ese PC. */
  autoShare: boolean
}
export const DEFAULT_SETTINGS: HostSettings = {
  fps: 60, maxKbps: 20_000, maxHeight: 0, codec: 'h264', combo: COMBO_BUTTONS.LB | COMBO_BUTTONS.RB | COMBO_BUTTONS.Select, ownPad: true, autoShare: true,
}

export interface Identity { key: string; name: string; userId?: string }
export type ShareState = 'off' | 'starting' | 'on'
export type Platform = 'linux' | 'windows'
export const PLATFORMS: readonly Platform[] = ['linux', 'windows']

export interface PeerView { id: string; name: string; status: 'pending' | 'connecting' | 'connected'; perms: Perms; slots: number[]; userId?: string }
export interface HostView {
  id: string; name: string; online: boolean; platform?: Platform; share: ShareState; error?: string
  /** Por qué ese PC no puede recibir mandos, si no puede. */
  padProblem?: string
  /** Formatos que ese PC codifica por hardware, además de H.264. */
  codecs: Codec[]
  /** Números de jugador de los mandos de ese PC. */
  seats: number[]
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

const clamp = (v: unknown, lo: number, hi: number, dflt: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : dflt

/** Nunca se confía en la forma de lo que llega por la red. */
export function cleanPerms(v: unknown, dflt: Perms = DEFAULT_PERMS): Perms {
  const o = (v ?? {}) as Record<string, unknown>
  const pick = (k: keyof Perms) => (typeof o[k] === 'boolean' ? (o[k] as boolean) : dflt[k])
  return { audio: pick('audio'), gamepad: pick('gamepad'), keyboard: pick('keyboard'), mouse: pick('mouse') }
}
export function cleanActive(v: unknown): Active {
  const o = (v ?? {}) as Record<string, unknown>
  return { gamepad: o.gamepad === true, keyboard: o.keyboard === true, mouse: o.mouse === true }
}
export function cleanSettings(v: unknown, base: HostSettings = DEFAULT_SETTINGS): HostSettings {
  const o = (v ?? {}) as Record<string, unknown>
  return {
    fps: clamp(o.fps, 30, 144, base.fps),
    maxKbps: clamp(o.maxKbps, 2_000, 80_000, base.maxKbps),
    maxHeight: clamp(o.maxHeight, 0, 4320, base.maxHeight),
    codec: CODECS.find((c) => c === o.codec) ?? base.codec,
    combo: cleanCombo(o.combo) || base.combo,
    ownPad: typeof o.ownPad === 'boolean' ? o.ownPad : base.ownPad,
    autoShare: typeof o.autoShare === 'boolean' ? o.autoShare : base.autoShare,
  }
}
/** Al menos dos botones, para que no se abra jugando. */
export function cleanCombo(v: unknown): number {
  const bits = typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= COMBO_MASK ? v & COMBO_MASK : 0
  return bits & (bits - 1) ? bits : 0
}
export const cleanCodecs = (v: unknown): Codec[] => (Array.isArray(v) ? CODECS.filter((c) => v.includes(c)) : [])
export function cleanName(v: unknown, max = 32): string {
  return typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, max) : ''
}
