// Qué está usando cada amigo en este instante. Cambia a cada momento, así que va aparte del estado general.
import { useSyncExternalStore } from 'react'
import type { Active } from '../../../server/src/types.ts'
import { socket } from './api.ts'

const now = new Map<string, Active>()
const listeners = new Set<() => void>()
socket.on((m) => {
  if (m.t === 'active') now.set(m.id, m.on)
  else if (m.t === 'close') now.clear()
  else return
  listeners.forEach((f) => f())
})
const subscribe = (f: () => void) => {
  listeners.add(f)
  return () => void listeners.delete(f)
}

/** `id` es la conexión de un amigo, o el PC para su propio mando. */
export const useActive = (id: string): Active | undefined => useSyncExternalStore(subscribe, () => now.get(id))
