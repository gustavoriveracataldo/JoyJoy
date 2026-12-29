import assert from 'node:assert/strict'
import { test } from 'node:test'
import { rate, recommend } from '../src/lib/speed.ts'

const now = { maxHeight: 0, fps: 60, maxKbps: 20_000, codec: 'h264' } as const

test('la velocidad cuenta solo lo enviado dentro del intervalo', () => {
  const sent = [{ bytes: 1e6, from: 0, to: 1000 }, { bytes: 1e6, from: 500, to: 1500 }, { bytes: 1e6, from: 3000, to: 4000 }]
  // Un megabyte entero y dos mitades en un segundo y medio menos.
  assert.equal(rate(sent, 0, 1500), 16 / 1.5)
  assert.equal(rate(sent, 500, 1000), 16)
  assert.equal(rate(sent, 1500, 3000), 0)
  assert.equal(rate([], 0, 0), 0)
})

test('las opciones recomendadas caben en la subida', () => {
  const show = (mbps: number, friends: number, h265 = false, fps = 60) => {
    const r = recommend(mbps, friends, h265 ? ['h264', 'h265'] : ['h264'], { ...now, fps })
    assert.ok(r.short || (r.maxKbps / 1000) * friends <= mbps, `${mbps} Mbps no alcanza para ${friends} × ${r.maxKbps}`)
    return `${r.maxHeight || 'pantalla'} ${r.fps} ${r.maxKbps / 1000} ${r.codec}${r.short ? ' corto' : ''}`
  }
  assert.equal(show(500, 1), 'pantalla 60 50 h264')
  // Si ya eligió más fluidez y le alcanza, se respeta.
  assert.equal(show(500, 1, true, 144), 'pantalla 144 50 h264')
  assert.equal(show(30, 1), '1440 60 21 h264')
  assert.equal(show(30, 2), '1080 60 10 h264')
  assert.equal(show(30, 4), '720 60 5 h264')
  assert.equal(show(10, 1), '720 60 7 h264')
  assert.equal(show(10, 1, true), '1080 60 7 h265')
  assert.equal(show(5, 1), '720 30 3 h264')
  assert.equal(show(5, 1, false, 144), '720 30 3 h264')
  assert.equal(show(5, 3), '720 30 2 h264 corto')
})
