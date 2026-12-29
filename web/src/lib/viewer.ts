// Lado de quien se conecta: recibe video y audio, y envía mandos, teclado y mouse.
import { CODECS, type Perms } from '../../../server/src/types.ts'
import { type ServerMessage, socket } from './api.ts'
import { PadSender } from './pads.ts'
import type { TableState } from './table.ts'

export type Phase = 'joining' | 'pending' | 'connecting' | 'playing' | 'retrying' | 'ended'
export interface NetStats { rtt: number; mbps: number; fps: number; loss: number; width: number; height: number; relay: boolean; codec: string }
export interface ViewerState {
  phase: Phase; hostName: string; reason?: string; notice?: string
  perms: Perms; slots: Record<number, number>; stats?: NetStats
  video?: MediaStream; audio?: MediaStream
  /** Pantalla para cambiar de puesto, mientras está abierta. */
  table?: TableState
}

/** Cuánto se insiste en volver a entrar tras un corte. El puesto se guarda 60 s en el host. */
const RETRY_FOR_MS = 60_000

/** Cuánto se espera la primera imagen antes de probar con H.264: algunas tarjetas dicen poder con un formato y no pueden. */
const BLANK_FOR_MS = 4_000
let basicOnly = false
/** Formatos de video que este equipo sabe mostrar. */
const receivable = () => {
  if (basicOnly) return ['h264']
  const mimes = new Set(RTCRtpReceiver.getCapabilities('video')?.codecs.map((c) => c.mimeType.toLowerCase()))
  return CODECS.filter((c) => mimes.has(`video/${c}`))
}

export class Viewer {
  state: ViewerState = { phase: 'joining', hostName: '', perms: { audio: false, gamepad: false, keyboard: false, mouse: false }, slots: {} }
  #hostId: string
  #subs = new Set<() => void>()
  #pc?: RTCPeerConnection
  #ctl?: RTCDataChannel
  #pad?: RTCDataChannel
  #input?: RTCDataChannel
  #pads: PadSender
  #off: () => void
  #statsTimer = 0
  #retryTimer = 0
  #lostAt = 0
  #blankSince = 0
  #queue = Promise.resolve()

  constructor(hostId: string) {
    this.#hostId = hostId
    this.#pads = new PadSender(
      (i, on) => this.#sendCtl({ t: 'pad', i, on }),
      (packet) => this.#pad?.readyState === 'open' && this.#pad.send(packet),
    )
    this.#off = socket.on((m) => this.#onServer(m))
    socket.open()
    this.#join()
  }
  subscribe = (f: () => void) => {
    this.#subs.add(f)
    return () => void this.#subs.delete(f)
  }
  #set(patch: Partial<ViewerState>) {
    this.state = { ...this.state, ...patch }
    this.#subs.forEach((f) => f())
  }

  #join() {
    socket.send({ t: 'join', hostId: this.#hostId, codecs: receivable() })
  }
  retry() {
    this.#lostAt = 0
    this.#set({ phase: 'joining', reason: undefined })
    this.#join()
  }
  close() {
    clearTimeout(this.#retryTimer)
    this.#off()
    this.#hangUp()
    socket.send({ t: 'leave' })
  }

  #onServer(m: ServerMessage) {
    switch (m.t) {
      case 'open':
        if (this.state.phase === 'joining' || this.state.phase === 'retrying') this.#join()
        return
      case 'close':
        // Al reconectar, el servidor ya no reconoce esta sesión: hay que entrar de nuevo.
        if (this.state.phase !== 'ended') this.#lost()
        return
      case 'pending':
        return this.#set({ phase: 'pending', hostName: m.hostName })
      case 'accepted':
        this.#set({ phase: 'connecting', hostName: m.hostName, perms: m.perms })
        return this.#connect(m.iceServers)
      case 'signal':
        this.#queue = this.#queue.then(() => this.#onSignal(m.data)).catch((e) => console.error('señalización:', e))
        return
      case 'perms':
        return this.#set({ perms: m.perms })
      case 'ended': {
        const retryable = m.reason === 'lost' || (this.#lostAt > 0 && (m.reason === 'offline' || m.reason === 'not-sharing'))
        if (retryable) return this.#lost()
        this.#hangUp()
        return this.#set({ phase: 'ended', reason: m.reason })
      }
    }
  }

  #lost() {
    this.#hangUp()
    this.#lostAt ||= Date.now()
    if (Date.now() - this.#lostAt > RETRY_FOR_MS) return this.#set({ phase: 'ended', reason: 'lost' })
    this.#set({ phase: 'retrying' })
    clearTimeout(this.#retryTimer)
    this.#retryTimer = window.setTimeout(() => this.#join(), 1500)
  }
  #hangUp() {
    clearInterval(this.#statsTimer)
    this.#pads.stop()
    this.#pc?.close()
    this.#pc = this.#ctl = this.#pad = this.#input = undefined
    this.#set({ video: undefined, audio: undefined, stats: undefined, slots: {}, table: undefined })
  }

  #connect(iceServers: RTCIceServer[]) {
    this.#hangUp()
    const pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' })
    this.#pc = pc
    pc.onicecandidate = (e) => e.candidate && socket.send({ t: 'signal', data: { candidate: e.candidate.toJSON() } })
    pc.ontrack = ({ track, receiver }) => {
      // Sin colchón: se muestra cada cuadro apenas llega.
      if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = track.kind === 'video' ? 0 : 20
      this.#set({ [track.kind]: new MediaStream([track]) })
    }
    pc.ondatachannel = ({ channel }) => {
      channel.binaryType = 'arraybuffer'
      if (channel.label === 'pad') this.#pad = channel
      if (channel.label === 'input') this.#input = channel
      if (channel.label === 'ctl') {
        this.#ctl = channel
        channel.onmessage = (e) => this.#onCtl(JSON.parse(e.data))
        const ready = () => this.#pads.start()
        if (channel.readyState === 'open') ready()
        else channel.onopen = ready
      }
    }
    pc.onconnectionstatechange = () => {
      if (pc !== this.#pc) return
      if (pc.connectionState === 'connected') {
        this.#lostAt = 0
        this.#set({ phase: 'playing' })
        clearInterval(this.#statsTimer)
        this.#statsTimer = window.setInterval(() => void this.#measure(pc), 500)
      }
      if (pc.connectionState === 'failed') {
        socket.send({ t: 'leave' })
        this.#lost()
      }
    }
  }
  async #onSignal(data: { sdp?: RTCSessionDescriptionInit; candidate?: RTCIceCandidateInit }) {
    const pc = this.#pc
    if (!pc) return
    if (data.sdp) {
      await pc.setRemoteDescription(data.sdp)
      if (basicOnly) {
        const codecs = RTCRtpReceiver.getCapabilities('video')?.codecs.filter((c) => /H264|rtx/i.test(c.mimeType)) ?? []
        pc.getTransceivers().find((t) => t.receiver.track.kind === 'video')?.setCodecPreferences(codecs)
      }
      const answer = await pc.createAnswer()
      // Sonido estéreo: por omisión los navegadores piden mono.
      answer.sdp = answer.sdp?.replace(/(a=fmtp:\d+ .*useinbandfec=1)(?!.*stereo)/g, '$1;stereo=1')
      await pc.setLocalDescription(answer)
      socket.send({ t: 'signal', data: { sdp: { type: 'answer', sdp: pc.localDescription!.sdp } } })
    } else if (data.candidate) await pc.addIceCandidate(data.candidate)
  }

  #onCtl(m: any) {
    if (m.t === 'rumble') this.#pads.rumble(m.i, m.s, m.w, m.ms)
    if (m.t === 'notice') this.#set({ notice: String(m.text) })
    if (m.t === 'table') this.#set({ table: m.open ? m : undefined })
    if (m.t === 'slot') {
      const slots = { ...this.state.slots }
      if (m.n) slots[m.i] = m.n
      else delete slots[m.i]
      this.#set({ slots })
    }
  }
  #sendCtl(m: unknown) {
    if (this.#ctl?.readyState === 'open') this.#ctl.send(JSON.stringify(m))
  }
  sendInput(m: unknown) {
    if (this.#input?.readyState === 'open') this.#input.send(JSON.stringify(m))
  }
  /** Pide abrir o cerrar la pantalla de puestos en el PC que comparte. */
  setTable(open: boolean) {
    this.#sendCtl({ t: 'table', open })
  }
  dismissNotice = () => this.#set({ notice: undefined })

  #last = { lost: 0, received: 0, bytes: 0, at: 0 }
  async #measure(pc: RTCPeerConnection) {
    const report = await pc.getStats()
    if (pc !== this.#pc) return
    let video: any
    let pair: any
    report.forEach((s) => {
      if (s.type === 'inbound-rtp' && s.kind === 'video') video = s
      if (s.type === 'transport' && s.selectedCandidatePairId) pair = report.get(s.selectedCandidatePairId)
      if (!pair && s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s
    })
    if (!video) return
    const now = performance.now()
    const codec = String(report.get(video.codecId)?.mimeType ?? '').replace('video/', '')
    if (!video.packetsReceived || video.framesDecoded || codec === 'H264') this.#blankSince = 0
    else if (now - (this.#blankSince ||= now) > BLANK_FOR_MS) {
      console.warn(`no se pudo mostrar el video en ${codec}: se vuelve a entrar con H.264`)
      basicOnly = true
      socket.send({ t: 'leave' })
      return this.#lost()
    }
    const prev = this.#last
    this.#last = { lost: video.packetsLost ?? 0, received: video.packetsReceived ?? 0, bytes: video.bytesReceived ?? 0, at: now }
    if (!prev.at || this.#last.received < prev.received) return
    const lost = Math.max(0, this.#last.lost - prev.lost)
    const total = lost + this.#last.received - prev.received
    const loss = total > 0 ? lost / total : 0
    const rtt = (pair?.currentRoundTripTime ?? 0) * 1000
    this.#sendCtl({ t: 'stats', loss, rtt })
    this.#set({
      stats: {
        rtt, loss, mbps: ((this.#last.bytes - prev.bytes) * 8) / (now - prev.at) / 1000, fps: Math.round(video.framesPerSecond ?? 0),
        width: video.frameWidth ?? 0, height: video.frameHeight ?? 0, relay: report.get(pair?.localCandidateId)?.candidateType === 'relay',
        codec: codec.replace(/^H(\d)/, 'H.$1'),
      },
    })
  }
}

export const REASONS: Record<string, string> = {
  offline: 'Ese PC no está disponible.',
  'not-sharing': 'Todavía no está compartiendo su pantalla.',
  full: 'Ya hay demasiada gente conectada.',
  rejected: 'No aceptaron la conexión.',
  kicked: 'Te desconectaron de la sesión.',
  stopped: 'Dejó de compartir su pantalla.',
  lost: 'Se perdió la conexión.',
}
