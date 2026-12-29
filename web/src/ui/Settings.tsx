import { type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { cleanCombo, COMBO_BUTTONS, DEFAULT_SETTINGS, type HostView } from '../../../server/src/types.ts'
import { api } from '../lib/api.ts'
import { type Audio, type AudioApp, desktop } from '../lib/desktop.ts'
import { readPad } from '../lib/pads.ts'
import { comboNames } from '../lib/table.ts'
import { thisPc } from '../lib/thispc.ts'
import { PadArt } from './Pad.tsx'
import { Dialog, ErrorText, useAction } from './parts.tsx'

const FORMATS = [
  { codec: 'h264', name: 'H.264', hint: 'el que reciben todos' },
  { codec: 'h265', name: 'H.265', hint: 'más nítido a la misma velocidad' },
  { codec: 'av1', name: 'AV1', hint: 'el más nítido' },
] as const

export function HostSettings({ host, here, onClose }: { host: HostView; here: boolean; onClose: () => void }) {
  const [run, error, busy] = useAction()
  const s = host.settings
  const [muted, setMuted] = useState(thisPc.muted)
  const [combo, setCombo] = useState(s.combo)
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const f = new FormData(e.currentTarget)
    void run(async () => {
      if (here) await thisPc.setMuted(muted)
      await api('PATCH', `hosts/${host.id}`, {
        name: f.get('name'), settings: {
          fps: Number(f.get('fps')), maxHeight: Number(f.get('maxHeight')), maxKbps: Number(f.get('mbps')) * 1000, codec: f.get('codec'),
          combo, ownPad: host.platform === 'linux' ? f.has('ownPad') : s.ownPad,
        },
      })
    }).then((ok) => ok && onClose())
  }
  const remove = () => run(async () => {
    await api('DELETE', `hosts/${host.id}`)
    if (here) await thisPc.forget()
  }).then((ok) => ok && onClose())

  const video = (
    <>
      <div className="pair">
        <label>Resolución<select name="maxHeight" defaultValue={s.maxHeight}>
          <option value={0}>La de tu pantalla</option>{[1440, 1080, 720].map((n) => <option key={n} value={n}>Hasta {n}p</option>)}
        </select></label>
        <label>Fluidez<select name="fps" defaultValue={s.fps}>{[30, 60, 120, 144].map((n) => <option key={n} value={n}>{n} FPS</option>)}</select></label>
      </div>
      <label>Velocidad máxima (Mbps)<input name="mbps" type="number" min={2} max={80} step={1} defaultValue={Math.round(s.maxKbps / 1000)} required />
        <small>Por cada persona conectada. Si la red no da abasto, baja sola.</small></label>
      <label>Formato de video<select name="codec" defaultValue={s.codec}>
        {FORMATS.map(({ codec, name, hint }) => {
          const able = codec === 'h264' || !host.codecs.length || host.codecs.includes(codec)
          return <option key={codec} value={codec} disabled={!able && codec !== s.codec}>{name}: {able ? hint : 'tu tarjeta de video no lo codifica'}</option>
        })}
      </select><small>A quien no pueda recibirlo le llega en H.264. Rige para quien entre después de guardar.</small></label>
    </>
  )
  const pads = (
    <>
      <ComboPicker combo={combo} onChange={setCombo} />
      {host.platform === 'linux'
        ? (
            <div>
              <label className="check"><input type="checkbox" name="ownPad" defaultChecked={s.ownPad} />Mi mando también cambia de puesto</label>
              <small className="muted">Mientras compartes, tu mando entra al juego a través de uno virtual, así que comparte antes de abrir el juego. Si un juego te toma como jugador 2, apaga esta opción.</small>
            </div>
          )
        : <small className="muted">En Windows se cambian de puesto tus amigos entre ellos; tu propio mando se queda en el 1.</small>}
    </>
  )
  const pc = (
    <>
      <label>Nombre<input name="name" defaultValue={host.name} maxLength={32} required /><small>Así lo ven tus amigos.</small></label>
      <div className="row spread wrap">
        <small className="muted grow">Quitarlo de tu cuenta desconecta a quien esté jugando.</small>
        <button type="button" className="kick" disabled={busy} onClick={() => confirm(`¿Quitar «${host.name}» de tu cuenta? Se desconectará a quien esté jugando.`) && void remove()}>Quitar este PC</button>
      </div>
    </>
  )
  return (
    <Dialog title={`Ajustes de ${host.name}`} wide onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <Tabs tabs={[
          { name: 'Video', body: video },
          { name: 'Mandos', body: pads },
          ...(here && desktop?.audio ? [{ name: 'Sonido', body: <SoundPicker muted={muted} onChange={setMuted} /> }] : []),
          { name: 'Este PC', body: pc },
        ]} />
        <ErrorText>{error}</ErrorText>
        <div className="row"><button className="primary" disabled={busy || !cleanCombo(combo)}>Guardar</button></div>
      </form>
    </Dialog>
  )
}

/** Todas las secciones siguen en el formulario y ocupan el mismo lugar: al cambiar de pestaña nada se pierde ni salta. */
function Tabs({ tabs }: { tabs: { name: string; body: ReactNode }[] }) {
  const [at, setAt] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  const move = (e: KeyboardEvent) => {
    const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: tabs.length - 1 }[e.key]
    if (to === undefined) return
    e.preventDefault()
    const next = (to + tabs.length) % tabs.length
    setAt(next)
    ;(list.current!.children[next] as HTMLElement).focus()
  }
  return (
    <>
      <div className="tabs" role="tablist" ref={list} onKeyDown={move}>
        {tabs.map(({ name }, i) => (
          <button key={name} type="button" role="tab" id={`tab-${i}`} aria-controls={`panel-${i}`} aria-selected={i === at} tabIndex={i === at ? 0 : -1} onClick={() => setAt(i)}>{name}</button>
        ))}
      </div>
      <div className="panels">
        {/* Si al guardar falta algo en otra pestaña, se muestra esa. */}
        {tabs.map(({ name, body }, i) => (
          <div key={name} className="stack" role="tabpanel" id={`panel-${i}`} aria-labelledby={`tab-${i}`} data-shown={i === at || undefined} onInvalidCapture={() => setAt(i)}>{body}</div>
        ))}
      </div>
    </>
  )
}

/** La combinación que abre la pantalla de puestos: se elige en el dibujo o se graba con un mando. */
function ComboPicker({ combo, onChange }: { combo: number; onChange: (combo: number) => void }) {
  const [held, setHeld] = useState(0)
  const [recording, setRecording] = useState(false)
  // Mientras se graba: todo lo que se presionó desde la última vez que se soltaron los botones.
  const taken = useRef(0)
  useEffect(() => {
    let frame = 0
    const look = () => {
      let now = 0
      for (const pad of navigator.getGamepads()) {
        if (!pad?.connected) continue
        const s = readPad(pad)
        now |= s.buttons | (s.lt > 100 ? COMBO_BUTTONS.LT : 0) | (s.rt > 100 ? COMBO_BUTTONS.RT : 0)
      }
      setHeld(now)
      frame = requestAnimationFrame(look)
    }
    look()
    return () => cancelAnimationFrame(frame)
  }, [])
  useEffect(() => {
    if (!recording) return
    if (held) {
      taken.current |= held
      return
    }
    const chosen = cleanCombo(taken.current)
    taken.current = 0
    if (chosen) {
      onChange(chosen)
      setRecording(false)
    }
  }, [held, recording, onChange])
  return (
    <div className="combo">
      <PadArt combo={recording ? taken.current | held : combo} held={held} onToggle={recording ? undefined : (bit) => onChange(combo ^ bit)} />
      <div>
        <h3>Cambiar de puesto</h3>
        <p>Mantén estos botones medio segundo en cualquier mando.</p>
        <p className={recording || !cleanCombo(combo) ? 'warn' : 'muted'} role="status">
          {recording ? 'Presiona juntos los que quieras y suéltalos.' : cleanCombo(combo) ? comboNames(combo).join(' + ') : 'Elige al menos dos, para que no se abra jugando.'}
        </p>
        <div className="row wrap">
          <button type="button" onClick={() => setRecording(!recording)}>{recording ? 'Cancelar' : 'Elegir con el mando'}</button>
          {combo !== DEFAULT_SETTINGS.combo && !recording && <button type="button" className="quiet" onClick={() => onChange(DEFAULT_SETTINGS.combo)}>Restaurar</button>}
        </div>
      </div>
      <small className="muted">Toca los botones del dibujo para elegir otros. Lo que presiones en tu mando se marca en blanco.</small>
    </div>
  )
}

// Siempre a la vista: Discord solo abre su sonido durante una llamada, y es la app que más se silencia.
const DISCORD: AudioApp = { key: 'discord', name: 'Discord' }

/** Elige qué apps de este PC oyen tus amigos. */
function SoundPicker({ muted, onChange }: { muted: AudioApp[]; onChange: (apps: AudioApp[]) => void }) {
  const [audio, setAudio] = useState<Audio>()
  useEffect(() => {
    let timer: number | undefined
    let open = true
    const look = async () => {
      const now = await desktop!.audio!().catch(() => undefined)
      if (!open) return
      if (now) setAudio(now)
      timer = window.setTimeout(() => void look(), 2000)
    }
    void look()
    return () => {
      open = false
      clearTimeout(timer)
    }
  }, [])
  const rows = new Map([DISCORD, ...muted, ...(audio?.apps ?? [])].map((a) => [a.key, a.name]))
  return (
    <fieldset className="sound">
      <legend>Qué apps oyen tus amigos</legend>
      <p className="muted">Apaga las que no quieras transmitir; tú las sigues oyendo. Si están juntos en una llamada de Discord, apágalo para que no se oigan doble.</p>
      <div className="perms">
        {[...rows].map(([key, name]) => {
          const heard = !muted.some((a) => a.key === key)
          return (
            <button key={key} type="button" role="switch" aria-checked={heard} disabled={heard && !!audio?.problem}
              onClick={() => onChange(heard ? [...muted, { key, name }] : muted.filter((a) => a.key !== key))}>
              <span className="name">{name}</span><i aria-hidden="true" />
            </button>
          )
        })}
      </div>
      {audio?.problem ? <p className="warn">{audio.problem}</p> : <small className="muted">Aparecen las apps que tienen el sonido abierto. Si falta una, reproduce algo en ella.</small>}
    </fieldset>
  )
}
