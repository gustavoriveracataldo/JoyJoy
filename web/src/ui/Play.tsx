import { type PointerEvent, type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { REASONS, Viewer, type ViewerState } from '../lib/viewer.ts'
import { go } from './App.tsx'
import { Seat } from './parts.tsx'
import { Table } from './Table.tsx'

export function Play({ hostId }: { hostId: string }) {
  const [viewer, setViewer] = useState<Viewer>()
  useEffect(() => {
    const v = new Viewer(hostId)
    setViewer(v)
    return () => v.close()
  }, [hostId])
  return viewer ? <Stage viewer={viewer} /> : null
}

function Stage({ viewer }: { viewer: Viewer }) {
  const s = useSyncExternalStore(viewer.subscribe, () => viewer.state)
  const stage = useRef<HTMLDivElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const audio = useRef<HTMLAudioElement>(null)
  const [volume, setVolume] = useState(1)
  const [blocked, setBlocked] = useState(false)
  const [awake, setAwake] = useState(true)
  const [menu, setMenu] = useState(false)
  const [fresh, setFresh] = useState(true)
  const playing = s.phase === 'playing'

  useEffect(() => { if (video.current) video.current.srcObject = s.video ?? null }, [s.video])
  useEffect(() => {
    const el = audio.current!
    el.srcObject = s.audio ?? null
    if (s.audio) el.play().then(() => setBlocked(false), () => setBlocked(true))
  }, [s.audio])
  useEffect(() => { audio.current!.volume = volume }, [volume])

  // El cursor se esconde si no se mueve. Las indicaciones solo salen al empezar.
  useEffect(() => {
    if (!awake || !playing) return
    const t = setTimeout(() => setAwake(false), 3000)
    return () => clearTimeout(t)
  }, [awake, playing])
  useEffect(() => {
    if (!playing) return
    const t = setTimeout(() => setFresh(false), 8000)
    return () => clearTimeout(t)
  }, [playing])

  // Con el menú o los puestos en pantalla, el teclado y el mouse son para ellos y no para el juego.
  const free = playing && !menu && !s.table
  useKeyboard(viewer, free && s.perms.keyboard)
  const mouse = useMouse(viewer, stage, free && s.perms.mouse)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.altKey && e.code === 'KeyJ') setMenu((open) => !open)
      else if (e.code === 'Escape') setMenu(false)
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [])

  const fullscreen = async () => {
    if (document.fullscreenElement) return document.exitFullscreen()
    await stage.current?.requestFullscreen({ navigationUI: 'hide' })
    // Permite que Escape llegue al juego; para salir se mantiene presionado.
    await (navigator as { keyboard?: { lock(): Promise<void> } }).keyboard?.lock().catch(() => {})
  }
  const seats = Object.values(s.slots)
  return (
    <div className="stage" ref={stage} data-idle={(free && !awake) || undefined} onPointerMove={() => setAwake(true)}>
      <video ref={video} autoPlay muted playsInline {...mouse} onDoubleClick={() => !s.perms.mouse && void fullscreen()} />
      <audio ref={audio} />
      {!playing && <Waiting s={s} viewer={viewer} />}

      <Hub open={menu} onToggle={setMenu}>
        <header className="row spread"><strong>{s.hostName}</strong><button onClick={() => go('/')}>Salir</button></header>
        {playing && (
          <div className="row wrap">
            {seats.length
              ? <>{seats.map((n) => <Seat key={n} n={n} />)}<button onClick={() => { setMenu(false); viewer.setTable(true) }}>Cambiar puestos</button></>
              : <span className="muted">{s.perms.gamepad ? 'Conecta tu mando y presiona un botón' : 'Solo estás mirando'}</span>}
          </div>
        )}
        <label className="volume">Volumen<input type="range" min={0} max={1} step={0.05} value={volume} onChange={(e) => setVolume(Number(e.target.value))} /></label>
        <button onClick={() => { setMenu(false); void fullscreen() }}>Pantalla completa</button>
        {s.stats && (
          <p className="stats" title={s.stats.relay ? 'La conexión pasa por el servidor de retransmisión' : 'Conexión directa entre ambos PC'}>
            {Math.round(s.stats.rtt)} ms · {s.stats.fps} FPS · {s.stats.mbps.toFixed(1)} Mbps · {s.stats.height}p {s.stats.codec}{s.stats.relay && ' · retransmitido'}
            {s.stats.loss > 0.02 && <b> · {Math.round(s.stats.loss * 100)} % perdido</b>}
          </p>
        )}
      </Hub>
      {s.table && <Table table={s.table} owner={s.hostName} onClose={() => viewer.setTable(false)} />}

      <div className="toasts">
        {s.notice && <p role="alert">{s.notice}<button className="quiet" onClick={viewer.dismissNotice}>Entendido</button></p>}
        {playing && blocked && <p>Tu navegador silenció el sonido.<button className="primary" onClick={() => void audio.current!.play().then(() => setBlocked(false))}>Activar sonido</button></p>}
        {free && fresh && s.perms.gamepad && !seats.length && <p className="muted">Conecta tu mando y presiona un botón.</p>}
        {free && fresh && s.perms.mouse && <p className="muted">Haz clic para controlar el mouse. Ctrl + Alt + J lo suelta y abre el menú.</p>}
      </div>
    </div>
  )
}

const PLACE = 'joyjoy.menu'
/** Ícono que casi no se ve hasta acercar el mouse. Se puede arrastrar para que no tape nada del juego. */
function Hub({ open, onToggle, children }: { open: boolean; onToggle: (open: boolean) => void; children: ReactNode }) {
  const [at, setAt] = useState<[number, number]>(() => {
    const [x, y] = (localStorage.getItem(PLACE) ?? '').split(',').map(Number)
    return x! >= 0 && x! <= 1 && y! >= 0 && y! <= 1 ? [x!, y!] : [0, 0]
  })
  const drag = useRef<{ x: number; y: number; moved: boolean }>(undefined)
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const outside = (e: Event) => box.current?.contains(e.target as Node) || onToggle(false)
    addEventListener('pointerdown', outside, true)
    return () => removeEventListener('pointerdown', outside, true)
  }, [open, onToggle])
  const style = { '--x': at[0], '--y': at[1] } as Record<string, number>
  return (
    <div className="hub" ref={box} style={style} data-right={at[0] > 0.5 || undefined} data-low={at[1] > 0.5 || undefined}>
      <button aria-label="Menú de JoyJoy" aria-expanded={open}
        onPointerDown={(e) => {
          drag.current = { x: e.clientX, y: e.clientY, moved: false }
          e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onPointerMove={(e) => {
          const d = drag.current
          if (!d || (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 6)) return
          d.moved = true
          const place = (v: number, size: number) => Math.min(1, Math.max(0, (v - 34) / (size - 68)))
          setAt([place(e.clientX, innerWidth), place(e.clientY, innerHeight)])
        }}
        onPointerUp={() => {
          if (drag.current?.moved) localStorage.setItem(PLACE, at.map((v) => v.toFixed(3)).join())
        }}
        onClick={() => {
          if (!drag.current?.moved) onToggle(!open)
          drag.current = undefined
        }}>
        <img src="/icon.svg" width={28} height={28} alt="" draggable={false} />
      </button>
      <div className="menu" hidden={!open}>{children}</div>
    </div>
  )
}

function Waiting({ s, viewer }: { s: ViewerState; viewer: Viewer }) {
  const text: Record<string, [string, string]> = {
    joining: ['Entrando…', ''],
    pending: ['Esperando que te acepten', `Le avisamos a quien está en «${s.hostName}».`],
    connecting: ['Conectando…', 'Buscando la ruta más corta entre los dos PC.'],
    retrying: ['Reconectando…', 'Te guardamos tu número de jugador por un minuto.'],
    ended: [REASONS[s.reason ?? ''] ?? 'La sesión terminó.', ''],
  }
  const [title, detail] = text[s.phase] ?? ['', '']
  return (
    <div className="waiting" role="status">
      <h1>{title}</h1>
      {detail && <p className="muted">{detail}</p>}
      {s.phase === 'ended' && <div className="row"><button className="primary" onClick={() => viewer.retry()}>Intentar de nuevo</button><button onClick={() => go('/')}>Volver al inicio</button></div>}
    </div>
  )
}

function useKeyboard(viewer: Viewer, active: boolean) {
  useEffect(() => {
    if (!active) return
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement) return
      if (e.ctrlKey && e.altKey && e.code === 'KeyJ') return // atajo local para soltar el mouse
      e.preventDefault()
      if (!e.repeat && e.code) viewer.sendInput({ t: 'key', c: e.code, d: e.type === 'keydown' })
    }
    const release = () => viewer.sendInput({ t: 'release' })
    addEventListener('keydown', onKey)
    addEventListener('keyup', onKey)
    addEventListener('blur', release)
    return () => {
      release()
      removeEventListener('keydown', onKey)
      removeEventListener('keyup', onKey)
      removeEventListener('blur', release)
    }
  }, [viewer, active])
}

function useMouse(viewer: Viewer, stage: { current: HTMLElement | null }, active: boolean) {
  useEffect(() => {
    if (!active) return
    let [x, y, wx, wy] = [0, 0, 0, 0]
    const locked = () => document.pointerLockElement === stage.current
    const onMove = (e: MouseEvent) => {
      if (!locked()) return
      x += e.movementX
      y += e.movementY
      const [ix, iy] = [Math.trunc(x), Math.trunc(y)]
      if (!ix && !iy) return
      x -= ix
      y -= iy
      viewer.sendInput({ t: 'move', x: ix, y: iy })
    }
    const onButton = (e: MouseEvent) => {
      if (!locked()) return
      e.preventDefault()
      viewer.sendInput({ t: 'button', b: e.button, d: e.type === 'mousedown' })
    }
    const onWheel = (e: WheelEvent) => {
      if (!locked()) return
      e.preventDefault()
      const step = e.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? 100 : 3
      wx += e.deltaX / step
      wy += e.deltaY / step
      const [ix, iy] = [Math.trunc(wx), Math.trunc(wy)]
      wx -= ix
      wy -= iy
      if (ix || iy) viewer.sendInput({ t: 'wheel', x: ix, y: iy })
    }
    const onShortcut = (e: KeyboardEvent) => e.ctrlKey && e.altKey && e.code === 'KeyJ' && document.exitPointerLock()
    const onLock = () => locked() || viewer.sendInput({ t: 'release' })
    const noMenu = (e: Event) => e.preventDefault()
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mousedown', onButton)
    document.addEventListener('mouseup', onButton)
    document.addEventListener('wheel', onWheel, { passive: false })
    document.addEventListener('keydown', onShortcut)
    document.addEventListener('pointerlockchange', onLock)
    document.addEventListener('contextmenu', noMenu)
    return () => {
      if (locked()) document.exitPointerLock()
      viewer.sendInput({ t: 'release' })
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mousedown', onButton)
      document.removeEventListener('mouseup', onButton)
      document.removeEventListener('wheel', onWheel)
      document.removeEventListener('keydown', onShortcut)
      document.removeEventListener('pointerlockchange', onLock)
      document.removeEventListener('contextmenu', noMenu)
    }
  }, [viewer, stage, active])

  return {
    onPointerUp: (e: PointerEvent) => {
      if (!active || e.button !== 0 || document.pointerLockElement) return
      const lock = stage.current?.requestPointerLock as ((o?: object) => Promise<void> | undefined) | undefined
      // Movimiento sin aceleración: la pone el PC remoto. Si el sistema no lo admite, se usa el normal.
      void lock?.call(stage.current, { unadjustedMovement: true })?.catch(() => stage.current?.requestPointerLock())
    },
  }
}
