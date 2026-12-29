// "Este PC": lo registra en la cuenta y pone en marcha el motor que corresponda a su sistema.
import { api } from './api.ts'
import { type AudioApp, desktop, type ScreenSource } from './desktop.ts'
import { WebHost } from './webhost.ts'

type Choice = string | null | undefined

class ThisPc {
  id?: string
  error?: string
  /** Apps de este PC que tus amigos no oyen. */
  muted: AudioApp[] = desktop?.muted ?? []
  autostart = desktop?.autostart
  picking?: { screens: ScreenSource[]; choose: (id: Choice) => void }
  #user?: string
  #host?: WebHost
  #subs = new Set<() => void>()
  version = 0

  subscribe = (f: () => void) => {
    this.#subs.add(f)
    return () => void this.#subs.delete(f)
  }
  #changed() {
    this.version++
    this.#subs.forEach((f) => f())
  }

  async start(userId: string) {
    if (!desktop || this.#user === userId) return
    this.#user = userId
    this.error = undefined
    try {
      let device = await desktop.getDevice(userId)
      if (!device) {
        device = await api<{ id: string; token: string }>('POST', 'hosts', { name: desktop.hostname })
        await desktop.setDevice(userId, device)
      }
      if (this.#user !== userId) return
      this.id = device.id
      if (desktop.engine === 'native') await desktop.startNative(device.token)
      else {
        const url = `${location.origin.replace(/^http/, 'ws')}/ws/host`
        this.#host = new WebHost(desktop, url, device.token, this.muted.length > 0, (auto) => this.#pick(auto), () => void this.forget())
      }
    } catch (e) {
      this.#user = undefined
      this.error = e instanceof Error ? e.message : String(e)
    }
    this.#changed()
  }
  async stop() {
    this.#user = this.id = undefined
    this.#host?.close()
    this.#host = undefined
    await desktop?.stopNative()
    this.#changed()
  }
  async setMuted(apps: AudioApp[]) {
    await desktop?.setMuted?.(apps)
    this.muted = apps
    this.#host?.setMuting(apps.length > 0)
    this.#changed()
  }
  async setAutostart(on: boolean) {
    if (on === this.autostart) return
    await desktop?.setAutostart?.(on)
    this.autostart = on
  }
  /** Se quitó este PC de la cuenta: se borra su credencial. */
  async forget() {
    const user = this.#user
    await this.stop()
    if (user) await desktop?.setDevice(user, null)
  }

  /** Linux muestra su propio selector; en Windows se pregunta solo si hay más de una pantalla. */
  async #pick(auto: boolean): Promise<Choice> {
    if (desktop!.platform !== 'windows') return null
    const screens = await desktop!.screens()
    const last = screens.find((s) => s.id === localStorage.getItem('pantalla')) ?? screens[0]
    // Al abrir la app puede no haber nadie enfrente: se usa la última elegida.
    if (auto || screens.length < 2) return last?.id
    return new Promise((resolve) => {
      this.picking = {
        screens,
        choose: (id) => {
          this.picking = undefined
          this.#changed()
          if (id) localStorage.setItem('pantalla', id)
          resolve(id)
        },
      }
      this.#changed()
    })
  }
}

export const thisPc = new ThisPc()
