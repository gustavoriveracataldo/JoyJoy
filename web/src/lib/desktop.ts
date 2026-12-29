// Puente con la app de escritorio. En un navegador normal no existe y todo lo de "este PC" se oculta.
import type { Platform } from '../../../server/src/types.ts'

export interface Device { id: string; token: string }
/** `key` es el nombre del programa: identifica a la app aunque se reinicie. */
export interface AudioApp { key: string; name: string }
export interface Audio { apps: (AudioApp & { playing: boolean })[]; problem?: string }
export interface ScreenSource { id: string; name: string; thumb: string }

export interface Desktop {
  platform: Platform
  hostname: string
  /** `native`: el motor de Linux hace todo. `web`: esta misma página captura y transmite. */
  engine: 'native' | 'web'
  getDevice(userId: string): Promise<Device | null>
  setDevice(userId: string, device: Device | null): Promise<void>
  startNative(token: string): Promise<void>
  stopNative(): Promise<void>
  screens(): Promise<ScreenSource[]>
  /** Elige la pantalla para la próxima captura y ejecuta `window.__joyjoyCapture` como si fuera un clic. */
  capture(sourceId: string | null): Promise<void>
  input(message: unknown): void
  onInput(listener: (message: any) => void): void
  /** Apps silenciadas al abrir la app. */
  muted?: AudioApp[]
  /** Apps con el sonido abierto. Las versiones antiguas de la app no lo tienen. */
  audio?(): Promise<Audio>
  setMuted?(apps: AudioApp[]): Promise<void>
  /** Sonido del PC sin las apps silenciadas: f32 estéreo intercalado a 48 kHz. */
  startMix?(listener: (pcm: Uint8Array) => void): Promise<void>
  stopMix?(): Promise<void>
  setSharing(on: boolean): void
  notify(title: string, body: string): void
  changeServer(): void
}

declare global {
  interface Window { joyjoy?: Desktop; __joyjoyCapture?: () => void }
}

export const desktop = window.joyjoy
