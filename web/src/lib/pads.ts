// Lectura de los mandos de este equipo y su formato en la red (ver `parse_pad` en native/src/input/mod.rs).

export interface PadState { buttons: number; lt: number; rt: number; lx: number; ly: number; rx: number; ry: number }

const axis = (v = 0) => Math.round(Math.max(-1, Math.min(1, v)) * 32767)
const trigger = (v = 0) => Math.round(Math.max(0, Math.min(1, v)) * 255)

export function readPad(pad: Gamepad): PadState {
  const { buttons: b, axes: a } = pad
  const bits = (map: readonly (readonly [number, number])[]) =>
    map.reduce((acc, [from, to]) => (b[from]?.pressed ? acc | (1 << to) : acc), 0)
  if (pad.mapping !== 'standard' && a.length >= 8) {
    // Firefox en Linux entrega los mandos tal como los informa el kernel, con los gatillos como ejes de -1 a 1.
    // Un 0 exacto significa que el gatillo aún no se ha tocado.
    const t = (v = 0) => (v === 0 ? 0 : trigger((v + 1) / 2))
    const hat = (v = 0, neg: number, pos: number) => (v < -0.5 ? 1 << neg : v > 0.5 ? 1 << pos : 0)
    return {
      buttons: bits([[0, 0], [1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [6, 8], [7, 9], [8, 6], [9, 10], [10, 11]]) | hat(a[6], 14, 15) | hat(a[7], 12, 13),
      lt: t(a[2]), rt: t(a[5]), lx: axis(a[0]), ly: axis(a[1]), rx: axis(a[3]), ry: axis(a[4]),
    }
  }
  return {
    // El botón guía (16) ocupa el bit 6, libre porque los gatillos viajan como valor analógico.
    buttons: bits([[0, 0], [1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [8, 8], [9, 9], [10, 10], [11, 11], [12, 12], [13, 13], [14, 14], [15, 15], [16, 6]]),
    lt: trigger(b[6]?.value), rt: trigger(b[7]?.value), lx: axis(a[0]), ly: axis(a[1]), rx: axis(a[2]), ry: axis(a[3]),
  }
}

export const NEUTRAL: PadState = { buttons: 0, lt: 0, rt: 0, lx: 0, ly: 0, rx: 0, ry: 0 }
export const samePad = (a: PadState, b: PadState) => (Object.keys(a) as (keyof PadState)[]).every((k) => a[k] === b[k])

export function encodePad(index: number, seq: number, s: PadState): ArrayBuffer {
  const v = new DataView(new ArrayBuffer(16))
  v.setUint8(0, 1)
  v.setUint8(1, index)
  v.setUint16(2, seq, true)
  v.setUint16(4, s.buttons, true)
  v.setUint8(6, s.lt)
  v.setUint8(7, s.rt)
  v.setInt16(8, s.lx, true)
  v.setInt16(10, s.ly, true)
  v.setInt16(12, s.rx, true)
  v.setInt16(14, s.ry, true)
  return v.buffer
}

const MAX_PADS = 4
const HEARTBEAT_MS = 250

/** Vigila los mandos y envía cada cambio de inmediato, más unas repeticiones por si se pierde un paquete. */
export class PadSender {
  #sent = new Map<number, { state: PadState; at: number; seq: number; repeats: number }>()
  #timer = 0
  #plug: (index: number, on: boolean) => void
  #send: (packet: ArrayBuffer) => void

  constructor(plug: (index: number, on: boolean) => void, send: (packet: ArrayBuffer) => void) {
    this.#plug = plug
    this.#send = send
  }
  start() {
    this.#timer = window.setInterval(this.#poll, 4)
  }
  stop() {
    clearInterval(this.#timer)
    this.#sent.clear()
  }
  #poll = () => {
    const now = performance.now()
    const pads = navigator.getGamepads()
    for (let i = 0; i < MAX_PADS; i++) {
      const pad = pads[i]
      let last = this.#sent.get(i)
      if (!pad?.connected) {
        if (last) {
          this.#sent.delete(i)
          this.#plug(i, false)
        }
        continue
      }
      if (!last) {
        last = { state: NEUTRAL, at: 0, seq: 0, repeats: 0 }
        this.#sent.set(i, last)
        this.#plug(i, true)
      }
      // Sin foco no se envía nada: así no se juega sin querer desde otra ventana.
      const state = document.hasFocus() ? readPad(pad) : NEUTRAL
      const changed = !samePad(state, last.state)
      if (!changed && now - last.at < (last.repeats > 0 ? 15 : HEARTBEAT_MS)) continue
      last.repeats = changed ? 3 : Math.max(0, last.repeats - 1)
      last.state = state
      last.at = now
      last.seq = (last.seq + 1) & 0xffff
      this.#send(encodePad(i, last.seq, state))
    }
  }
  rumble(index: number, strong: number, weak: number, ms: number) {
    const actuator = navigator.getGamepads()[index]?.vibrationActuator
    void actuator?.playEffect('dual-rumble', { duration: Math.min(ms, 5000), strongMagnitude: strong / 65535, weakMagnitude: weak / 65535 }).catch(() => {})
  }
}
