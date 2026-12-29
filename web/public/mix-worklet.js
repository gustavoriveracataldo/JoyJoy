// Reproduce la mezcla que entrega la app. Compensa que su reloj y el del navegador no son idénticos.
const CUSHION = 1440 // 30 ms a 48 kHz
const LIMIT = CUSHION + 3840

class Mix extends AudioWorkletProcessor {
  constructor() {
    super()
    this.ring = new Float32Array(2 * 16384)
    this.read = this.size = 0 // en cuadros
    this.level = CUSHION
    this.playing = false
    this.port.onmessage = (e) => this.push(new Float32Array(e.data))
  }
  push(pcm) {
    const length = this.ring.length / 2
    const frames = Math.min(pcm.length / 2, length)
    for (let i = 0; i < frames; i++) {
      const at = ((this.read + this.size + i) % length) * 2
      this.ring[at] = pcm[i * 2]
      this.ring[at + 1] = pcm[i * 2 + 1]
    }
    this.size += frames
    // Tras un atasco se salta lo atrasado.
    if (this.size > LIMIT) {
      const skip = this.size - CUSHION
      this.read = (this.read + skip) % length
      this.size = CUSHION
    }
  }
  process(_inputs, [out]) {
    if (!this.playing) {
      if (this.size < CUSHION) return true
      this.playing = true
      this.level = this.size
    }
    const [left, right] = out
    const count = left.length
    this.level += (this.size - this.level) * 0.005
    const take = this.level > CUSHION + 480 ? count + 1 : this.level < CUSHION - 240 ? count - 1 : count
    if (this.size < take + 1) {
      this.playing = false
      return true
    }
    const length = this.ring.length / 2
    const step = (take - 1) / (count - 1)
    for (let i = 0; i < count; i++) {
      const at = i * step
      const whole = Math.floor(at)
      const t = at - whole
      const a = ((this.read + whole) % length) * 2
      const b = ((this.read + whole + 1) % length) * 2
      left[i] = this.ring[a] * (1 - t) + this.ring[b] * t
      right[i] = this.ring[a + 1] * (1 - t) + this.ring[b + 1] * t
    }
    this.read = (this.read + take) % length
    this.size -= take
    return true
  }
}
registerProcessor('mix', Mix)
