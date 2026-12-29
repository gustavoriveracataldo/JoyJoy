// Cuánto puede enviar este PC a internet, y qué opciones de video aguanta esa velocidad.
import type { Codec, HostSettings } from '../../../server/src/types.ts'

const URL = 'https://speed.cloudflare.com/__up'
const LINES = 4
const SECONDS = 7
/** En conexiones muy rápidas se termina antes: enviar más no cambia la recomendación. */
const ENOUGH = 200e6
const LARGEST = 8e6

interface Sent { bytes: number; from: number; to: number }

/** Mbps entre dos momentos. De cada envío cuenta solo la parte que cae entre ellos. */
export function rate(sent: Sent[], from: number, to: number): number {
  const bytes = sent.reduce((sum, s) => sum + (s.bytes * Math.max(0, Math.min(s.to, to) - Math.max(s.from, from))) / (s.to - s.from), 0)
  return to > from ? (bytes * 8) / (to - from) / 1000 : 0
}

/** Envía relleno por varias conexiones a la vez durante unos segundos. `onChange` recibe los Mbps hasta el momento. */
export async function measureUpload(onChange: (mbps: number) => void, signal: AbortSignal): Promise<number> {
  const filler = new Uint8Array(LARGEST)
  const noise = crypto.getRandomValues(new Uint8Array(65_536))
  for (let i = 0; i < LARGEST; i += noise.length) filler.set(noise.subarray(0, LARGEST - i), i)
  const limit = AbortSignal.any([signal, AbortSignal.timeout((SECONDS + 20) * 1000)])
  const sent: Sent[] = []
  let total = 0
  const start = performance.now()
  const over = () => performance.now() - start > SECONDS * 1000 || total > ENOUGH
  let end = 0
  await Promise.all(Array.from({ length: LINES }, async () => {
    let size = 64_000
    while (!over()) {
      const from = performance.now()
      const res = await fetch(URL, { method: 'POST', body: filler.subarray(0, size), signal: limit, referrerPolicy: 'no-referrer', credentials: 'omit' })
      if (!res.ok) throw new Error(`respondió ${res.status}`)
      const to = performance.now()
      sent.push({ bytes: size, from, to })
      total += size
      onChange(rate(sent, start + (to - start) / 4, to))
      // El próximo envío debería tomar medio segundo.
      size = Math.round(Math.min(LARGEST, Math.max(64_000, (size / (to - from)) * 500)))
    }
    end ||= performance.now()
  }))
  // El primer cuarto no cuenta: la conexión todavía está tomando velocidad.
  return rate(sent, start + (end - start) / 4, end)
}

export type Video = Pick<HostSettings, 'maxHeight' | 'fps' | 'maxKbps' | 'codec'>

/** Lo mejor que se ve fluido con cada velocidad, en Mbps por persona. */
const STEPS = [
  { from: 28, maxHeight: 0, fps: 60 },
  { from: 18, maxHeight: 1440, fps: 60 },
  { from: 9, maxHeight: 1080, fps: 60 },
  { from: 5, maxHeight: 720, fps: 60 },
  { from: 0, maxHeight: 720, fps: 30 },
]
/** Lo mínimo para jugar, en Mbps por persona. */
const LEAST = 2
const MOST = 50

/** Opciones para que `friends` personas a la vez no saturen la subida. `short`: ni así alcanza. */
export function recommend(mbps: number, friends: number, codecs: Codec[], now: Video): Video & { short: boolean } {
  // Se deja un margen: si la subida se llena, el juego y las llamadas de quien comparte se atrasan.
  const each = (mbps * 0.7) / friends
  // Con poca velocidad H.265 se nota: rinde como un 40 % más. Con mucha, H.264 se ve igual y lo reciben todos.
  const codec = each < 18 && codecs.includes('h265') ? 'h265' : 'h264'
  const worth = codec === 'h265' ? each * 1.4 : each
  const step = STEPS.find((s) => worth >= s.from)!
  return {
    maxHeight: step.maxHeight, fps: step.maxHeight === 0 ? Math.max(step.fps, now.fps) : step.fps,
    maxKbps: Math.min(MOST, Math.max(LEAST, Math.floor(each))) * 1000, codec, short: each < LEAST,
  }
}
