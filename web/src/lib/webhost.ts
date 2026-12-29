// Compartir desde Windows: la captura y la codificación por hardware las hace Chromium,
// y los mandos, el teclado y el mouse los aplica el programa nativo `joyjoy-input`.
// Habla el mismo protocolo que el motor de Linux (native/src/linux/engine.rs).
import { type Active, type Codec, DEFAULT_SETTINGS, type HostSettings, type Perms } from '../../../server/src/types.ts'
import { keepAlive } from './alive.ts'
import type { Desktop } from './desktop.ts'
import { type Mix, openMix } from './mix.ts'

type Bridge = Pick<Desktop, 'platform' | 'capture' | 'input' | 'onInput' | 'startMix' | 'stopMix' | 'autoShare'>

interface Peer { pc: RTCPeerConnection; ctl: RTCDataChannel; audio?: RTCRtpSender; video?: RTCRtpSender; early: RTCIceCandidateInit[]; timeout: number; perms: Perms }

export class WebHost {
  #desktop: Bridge
  #pick: (auto: boolean) => Promise<string | null | undefined>
  #url: string
  #token: string
  #ws?: WebSocket
  #stopped = false
  #retry = 500
  #settings: HostSettings = DEFAULT_SETTINGS
  #stream?: MediaStream
  #starting = false
  /** Todavía no se conecta por primera vez: ahí se decide si compartir al abrir. */
  #fresh = true
  #peers = new Map<string, Peer>()
  #onUnlinked: () => void
  #padProblem?: string
  #seats: number[] = []
  #owner = ''
  /** Hay apps silenciadas: se transmite la mezcla de la app y no el sonido completo del sistema. */
  #muting: boolean
  #mix?: Promise<Mix>

  /** `pick` dice qué pantalla compartir y puede preguntar, salvo al abrir la app; `undefined` cancela. */
  constructor(
    desktop: Bridge, url: string, token: string, muting: boolean,
    pick: (auto: boolean) => Promise<string | null | undefined>, onUnlinked: () => void = () => {},
  ) {
    this.#desktop = desktop
    this.#url = url
    this.#token = token
    this.#muting = muting
    this.#pick = pick
    this.#onUnlinked = onUnlinked
    desktop.onInput((m) => this.#onInput(m))
    desktop.input({ t: 'hello' })
    this.#open()
  }
  #open() {
    const ws = new WebSocket(this.#url, ['joyjoy', this.#token])
    this.#ws = ws
    keepAlive(ws)
    let queue = Promise.resolve()
    ws.onopen = () => {
      this.#retry = 500
      this.#hello()
      this.#announce()
      this.#send({ t: 'seats', seats: this.#seats })
      void hardwareCodecs().then((codecs) => this.#send({ t: 'codecs', codecs }))
    }
    ws.onmessage = (e) => {
      queue = queue.then(() => this.#onServer(JSON.parse(e.data))).catch((err) => console.error('host:', err))
    }
    ws.onclose = (e) => {
      this.#closePeers()
      if (e.code === 4001) this.#onUnlinked()
      if (this.#stopped || e.code === 4001 || e.code === 4000) return
      setTimeout(() => !this.#stopped && this.#open(), this.#retry)
      this.#retry = Math.min(this.#retry * 2, 15_000)
    }
  }
  close() {
    this.#stopped = true
    this.#stopSharing()
    this.#ws?.close()
  }
  setMuting(on: boolean) {
    if (this.#muting === on) return
    this.#muting = on
    if (this.#stream) void this.#switchSound()
  }
  async #switchSound() {
    if (!this.#muting) this.#closeMix()
    else if (!this.#mix) {
      this.#mix = openMix(this.#desktop)
      // Si falla no se transmite sonido: peor sería que se oyera lo que pediste silenciar.
      this.#mix.catch((e) => console.error('sonido por app:', e))
    }
    for (const p of this.#peers.values()) await this.#setAudio(p)
  }
  #closeMix() {
    void this.#mix?.then((m) => m.close(), () => {})
    this.#mix = undefined
  }
  #send(m: unknown) {
    if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify(m))
  }
  #hello() {
    this.#send({ t: 'hello', platform: this.#desktop.platform, padProblem: this.#padProblem })
  }
  #announce(error?: string) {
    const track = this.#stream?.getVideoTracks()[0]
    const { width, height } = track?.getSettings() ?? {}
    this.#send({
      t: 'share', state: track ? 'on' : this.#starting ? 'starting' : 'off', error,
      video: width ? `${width}×${height} a ${this.#settings.fps} FPS` : undefined,
    })
  }

  async #onServer(m: any) {
    switch (m.t) {
      case 'welcome':
        this.#owner = m.owner ?? ''
      // falls through
      case 'settings':
        this.#settings = { ...DEFAULT_SETTINGS, ...m.settings }
        this.#setTable()
        for (const p of this.#peers.values()) void this.#tune(p)
        if (this.#fresh && this.#settings.autoShare && this.#desktop.autoShare !== false) void this.#startSharing(true)
        this.#fresh = false
        return
      case 'share.start':
        // Sin esperar: elegir pantalla puede tardar y no debe frenar otros mensajes.
        return void this.#startSharing()
      case 'table':
        return this.#desktop.input({ t: 'table', open: m.open })
      case 'share.stop':
        this.#stopSharing()
        return this.#announce()
      case 'peer.accept':
        return this.#accept(m)
      case 'peer.perms': {
        const peer = this.#peers.get(m.peerId)
        if (!peer) return
        this.#desktop.input({ t: 'perms', peer: m.peerId, perms: m.perms })
        peer.perms = m.perms
        await this.#setAudio(peer)
        return
      }
      case 'peer.close':
        return this.#drop(m.peerId, m.forget)
      case 'signal': {
        const peer = this.#peers.get(m.peerId)
        if (!peer) return
        if (m.data.sdp) {
          await peer.pc.setRemoteDescription(m.data.sdp)
          for (const c of peer.early.splice(0)) await peer.pc.addIceCandidate(c).catch(() => {})
          await this.#tune(peer)
        } else if (m.data.candidate) {
          if (peer.pc.remoteDescription) await peer.pc.addIceCandidate(m.data.candidate).catch(() => {})
          else peer.early.push(m.data.candidate)
        }
      }
    }
  }

  /** La combinación que abre la pantalla de puestos. En Linux, además, el mando de este PC participa mientras se comparte. */
  #setTable() {
    const { combo, ownPad } = this.#settings
    this.#desktop.input({ t: 'settings', combo, own: ownPad && !!this.#stream && this.#desktop.platform === 'linux', host: this.#owner })
  }

  async #startSharing(auto = false) {
    if (this.#stream || this.#starting) return this.#announce()
    this.#starting = true
    this.#announce()
    let error: string | undefined
    try {
      const source = await this.#pick(auto)
      if (source === undefined) throw new Error('no se eligió ninguna pantalla')
      const { fps, maxHeight } = this.#settings
      const stream = await new Promise<MediaStream>((resolve, reject) => {
        // El navegador solo permite capturar tras un clic; la app ejecuta esto como si lo fuera.
        window.__joyjoyCapture = () => {
          const video = { frameRate: { ideal: fps, max: fps }, ...(maxHeight ? { height: { max: maxHeight } } : {}) }
          const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
          // Si el sistema no permite capturar el sonido, se comparte igual, sin él.
          navigator.mediaDevices.getDisplayMedia({ video, audio })
            .catch((e: DOMException) => (e.name === 'NotAllowedError' ? Promise.reject(e) : navigator.mediaDevices.getDisplayMedia({ video })))
            .then(resolve, reject)
        }
        this.#desktop.capture(source).catch(reject)
      })
      const track = stream.getVideoTracks()[0]!
      track.contentHint = 'motion'
      track.onended = () => {
        if (this.#stream !== stream) return
        this.#stopSharing()
        this.#announce('la captura terminó')
      }
      if (!this.#starting || this.#stopped) stream.getTracks().forEach((t) => t.stop())
      else {
        this.#stream = stream
        this.#setTable()
        if (this.#muting) await this.#switchSound()
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e)
    }
    this.#starting = false
    this.#announce(error)
  }
  #stopSharing() {
    this.#starting = false
    this.#closePeers(true)
    this.#stream?.getTracks().forEach((t) => t.stop())
    this.#stream = undefined
    this.#setTable()
    this.#closeMix()
  }

  async #accept(m: { peerId: string; identity: string; name: string; perms: Perms; iceServers: RTCIceServer[] }) {
    const id = m.peerId
    const video = this.#stream?.getVideoTracks()[0]
    if (!video) return this.#send({ t: 'peer.state', peerId: id, state: 'closed' })
    const pc = new RTCPeerConnection({ iceServers: m.iceServers, bundlePolicy: 'max-bundle' })
    const pad = pc.createDataChannel('pad', { ordered: false, maxRetransmits: 0 })
    const input = pc.createDataChannel('input')
    const ctl = pc.createDataChannel('ctl')
    const closed = () => {
      if (!this.#peers.has(id)) return
      this.#drop(id, false)
      this.#send({ t: 'peer.state', peerId: id, state: 'closed' })
    }
    const peer: Peer = { pc, ctl, early: [], timeout: window.setTimeout(closed, 30_000), perms: m.perms }
    this.#peers.set(id, peer)
    this.#desktop.input({ t: 'open', peer: id, identity: m.identity, name: m.name, perms: m.perms })

    pad.binaryType = 'arraybuffer'
    pad.onmessage = (e) => this.#desktop.input({ t: 'pad', peer: id, b: [...new Uint8Array(e.data)] })
    input.onmessage = (e) => this.#desktop.input({ t: 'input', peer: id, d: String(e.data) })
    ctl.onmessage = (e) => this.#desktop.input({ t: 'ctl', peer: id, d: String(e.data) })
    pc.onicecandidate = (e) => e.candidate && this.#send({ t: 'signal', peerId: id, data: { candidate: e.candidate.toJSON() } })
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        clearTimeout(peer.timeout)
        this.#send({ t: 'peer.state', peerId: id, state: 'connected' })
      }
      if (pc.connectionState === 'failed') closed()
    }

    // Cada pista en su propio grupo, para que el video no espere al audio.
    peer.video = pc.addTrack(video, new MediaStream())
    // Primero el formato elegido y después H.264: quien no pueda recibir uno usa el siguiente.
    const order = [this.#settings.codec, 'h264'].map((c) => `video/${c}`)
    const rank = (c: { mimeType: string }) => {
      const i = order.indexOf(c.mimeType.toLowerCase())
      return i < 0 ? order.length : i
    }
    const codecs = [...(RTCRtpSender.getCapabilities('video')?.codecs ?? [])].sort((a, b) => rank(a) - rank(b))
    pc.getTransceivers().find((t) => t.sender === peer.video)?.setCodecPreferences(codecs)
    peer.audio = pc.addTransceiver('audio', { direction: 'sendonly', streams: [new MediaStream()] }).sender
    await this.#setAudio(peer)
    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    this.#send({ t: 'signal', peerId: id, data: { sdp: { type: 'offer', sdp: pc.localDescription!.sdp } } })
  }
  async #setAudio(peer: Peer) {
    const mixed = this.#muting ? await this.#mix?.catch(() => undefined) : undefined
    const track = this.#muting ? mixed?.track : this.#stream?.getAudioTracks()[0]
    await peer.audio?.replaceTrack((peer.perms.audio && track) || null).catch(() => {})
  }
  async #tune(peer: Peer) {
    const params = peer.video?.getParameters()
    const encoding = params?.encodings[0]
    if (!params || !encoding) return
    encoding.maxBitrate = this.#settings.maxKbps * 1000
    encoding.maxFramerate = this.#settings.fps
    encoding.priority = encoding.networkPriority = 'high'
    params.degradationPreference = 'maintain-framerate'
    await peer.video!.setParameters(params).catch((e) => console.warn('parámetros de video:', e))
  }
  #drop(id: string, forget: boolean) {
    const peer = this.#peers.get(id)
    if (!peer) return
    this.#peers.delete(id)
    clearTimeout(peer.timeout)
    peer.pc.close()
    this.#desktop.input({ t: 'close', peer: id, forget: !!forget })
  }
  /** Con `forget` no se guardan los puestos: los mandos virtuales desaparecen al instante. */
  #closePeers(forget = false) {
    for (const id of [...this.#peers.keys()]) this.#drop(id, forget)
  }
  #onInput(m: { t: string; peer: string; d?: string; slots?: number[]; seats?: number[]; padProblem?: string; on?: Active }) {
    if (m.t === 'ready') {
      this.#padProblem = m.padProblem ?? undefined
      return this.#hello()
    }
    if (m.t === 'seats') {
      this.#seats = m.seats ?? []
      return this.#send({ t: 'seats', seats: this.#seats })
    }
    // Sin `peer` es el mando de este PC.
    if (m.t === 'active') return this.#send({ t: 'active', peerId: m.peer, on: m.on })
    const peer = this.#peers.get(m.peer)
    if (!peer) return
    if (m.t === 'slots') this.#send({ t: 'peer.state', peerId: m.peer, state: 'slots', slots: m.slots })
    if (m.t === 'ctl' && peer.ctl.readyState === 'open') peer.ctl.send(m.d!)
  }
}

/** Formatos que este PC codifica por hardware. H.264 está siempre, aunque sea en el procesador. */
async function hardwareCodecs(): Promise<Codec[]> {
  const can = async (codec: Codec, contentType: string) => {
    const video = { contentType, width: 1920, height: 1080, bitrate: 20_000_000, framerate: 60 }
    const info = await navigator.mediaCapabilities.encodingInfo({ type: 'webrtc', video }).catch(() => undefined)
    return info?.supported && info.powerEfficient ? [codec] : []
  }
  return ['h264', ...(await can('h265', 'video/H265')), ...(await can('av1', 'video/AV1'))]
}
