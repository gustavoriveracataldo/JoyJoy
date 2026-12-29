import { useSyncExternalStore } from 'react'
import type { StateView } from '../../../server/src/types.ts'
import { keepAlive } from './alive.ts'

export async function api<T = Record<string, never>>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response
  try {
    res = await fetch(`/api/${path}`, {
      method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    })
  } catch {
    throw new Error('No hay conexión con el servidor.')
  }
  const data = await res.json().catch(() => ({ error: 'El servidor respondió algo inesperado.' }))
  if (!res.ok) throw new Error(data.error)
  return data
}

export type ServerMessage = { t: string } & Record<string, any>

/** Una sola conexión con el servidor para toda la app. Se reconecta sola. */
class Socket {
  #ws?: WebSocket
  #wanted = false
  #retry = 500
  #timer = 0
  #listeners = new Set<(m: ServerMessage) => void>()
  #subs = new Set<() => void>()
  snapshot: { state: StateView | null; online: boolean } = { state: null, online: false }

  #set(patch: Partial<typeof this.snapshot>) {
    this.snapshot = { ...this.snapshot, ...patch }
    this.#subs.forEach((f) => f())
  }
  subscribe = (f: () => void) => {
    this.#subs.add(f)
    return () => void this.#subs.delete(f)
  }
  setState(state: StateView | null) {
    this.#set({ state })
  }
  open() {
    this.#wanted = true
    clearTimeout(this.#timer)
    if (this.#ws) return
    const ws = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/ws`)
    this.#ws = ws
    keepAlive(ws)
    ws.onopen = () => {
      this.#retry = 500
      this.#set({ online: true })
      this.#emit({ t: 'open' })
    }
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data) as ServerMessage
      if (msg.t === 'state') this.#set({ state: msg.state })
      this.#emit(msg)
    }
    ws.onclose = () => {
      if (this.#ws !== ws) return
      this.#ws = undefined
      this.#set({ online: false })
      this.#emit({ t: 'close' })
      if (this.#wanted) this.#timer = window.setTimeout(() => this.open(), this.#retry)
      this.#retry = Math.min(this.#retry * 2, 8000)
    }
  }
  close() {
    this.#wanted = false
    clearTimeout(this.#timer)
    const ws = this.#ws
    this.#ws = undefined
    ws?.close()
    this.#set({ online: false, state: null })
  }
  send(msg: ServerMessage) {
    if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify(msg))
  }
  on(f: (m: ServerMessage) => void) {
    this.#listeners.add(f)
    return () => void this.#listeners.delete(f)
  }
  #emit(m: ServerMessage) {
    this.#listeners.forEach((f) => f(m))
  }
}

export const socket = new Socket()
export const useServer = () => useSyncExternalStore(socket.subscribe, () => socket.snapshot)
