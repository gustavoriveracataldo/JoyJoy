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
  /** Falso solo en las pruebas: aquí no se comparte al abrir. */
  autoShare?: boolean
  getDevice(userId: string): Promise<Device | null>
  setDevice(userId: string, device: Device | null): Promise<void>
  startNative(token: string): Promise<void>
  stopNative(): Promise<void>
  /** Da en Linux el permiso para crear mandos virtuales. Devuelve el problema, o vacío si quedó listo. */
  allowPads?(): Promise<string>
  screens(): Promise<ScreenSource[]>
  /** Elige la pantalla para la próxima captura y ejecuta `window.__joyjoyCapture` como si fuera un clic. */
  capture(sourceId: string | null): Promise<void>
  input(message: unknown): void
  onInput(listener: (message: any) => void): void
  /** Apps silenciadas al abrir la app. */
  muted?: AudioApp[]
  /** Apps con el sonido abierto. Las versiones antiguas de la app no lo tienen. */
  audio?(): Promise<Audio>
  /** Icono de una app, como `data:`. */
  appIcon?(app: AudioApp): Promise<string | null>
  setMuted?(apps: AudioApp[]): Promise<void>
  /** Sonido del PC sin las apps silenciadas: f32 estéreo intercalado a 48 kHz. */
  startMix?(listener: (pcm: Uint8Array) => void): Promise<void>
  stopMix?(): Promise<void>
  /** `busy`: hay alguien conectado, así que la pantalla no debe apagarse. */
  setSharing(on: boolean, busy: boolean): void
  /** Se abre sola al iniciar sesión en el PC. No está al ejecutarla desde el código fuente. */
  autostart?: boolean
  setAutostart?(on: boolean): Promise<void>
  notify(title: string, body: string): void
  changeServer(): void
}

declare global {
  interface Window { joyjoy?: Desktop; __joyjoyCapture?: () => void }
}

export const desktop = window.joyjoy
