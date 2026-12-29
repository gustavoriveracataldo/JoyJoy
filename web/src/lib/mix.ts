// Pista de audio con el sonido de este PC, sin las apps silenciadas. La mezcla la hace un programa nativo.
import type { Desktop } from './desktop.ts'

export interface Mix { track: MediaStreamTrack; close(): void }

export async function openMix(desktop: Pick<Desktop, 'startMix' | 'stopMix'>): Promise<Mix> {
  const ctx = new AudioContext({ sampleRate: 48_000, latencyHint: 'interactive' })
  const close = () => {
    void desktop.stopMix?.()
    void ctx.close()
  }
  try {
    await ctx.audioWorklet.addModule('/mix-worklet.js')
    const node = new AudioWorkletNode(ctx, 'mix', { numberOfInputs: 0, outputChannelCount: [2] })
    const out = ctx.createMediaStreamDestination()
    node.connect(out)
    await desktop.startMix!((pcm) => {
      const copy = pcm.slice().buffer
      node.port.postMessage(copy, [copy])
    })
    return { track: out.stream.getAudioTracks()[0]!, close }
  } catch (e) {
    close()
    throw e
  }
}
