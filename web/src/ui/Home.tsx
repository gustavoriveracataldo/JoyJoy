import { type FormEvent, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { type Access, cleanCombo, COMBO_BUTTONS, type FriendView, type HostView, type PeerView, type Perms, type StateView } from '../../../server/src/types.ts'
import { api, socket, useServer } from '../lib/api.ts'
import { type Audio, type AudioApp, desktop } from '../lib/desktop.ts'
import { readPad } from '../lib/pads.ts'
import { comboNames } from '../lib/table.ts'
import { thisPc } from '../lib/thispc.ts'
import { go } from './App.tsx'
import { Dialog, ErrorText, Logo, PERMISSIONS, PermToggles, PLATFORM_NAMES, samePerms, Seat, useAction } from './parts.tsx'

const PRESETS: { name: string; hint: string; perms: Perms }[] = [
  { name: 'Jugar', hint: 'Ve, escucha y usa su mando', perms: { audio: true, gamepad: true, keyboard: false, mouse: false } },
  { name: 'Solo mirar', hint: 'Ve y escucha, sin controlar nada', perms: { audio: true, gamepad: false, keyboard: false, mouse: false } },
  { name: 'Control total', hint: 'También teclado y mouse: podrá usar tu PC como tú', perms: { audio: true, gamepad: true, keyboard: true, mouse: true } },
]

export function Home({ state }: { state: StateView }) {
  const { online } = useServer()
  useSyncExternalStore(thisPc.subscribe, () => thisPc.version)
  const mine = [...state.hosts].sort((a, b) => Number(b.id === thisPc.id) - Number(a.id === thisPc.id) || Number(b.online) - Number(a.online))
  const current = desktop && state.hosts.find((h) => h.id === thisPc.id)

  // La app sigue en la bandeja mientras se comparte, y avisa cuando alguien quiere entrar.
  const sharing = current?.share === 'on'
  useEffect(() => desktop?.setSharing(sharing), [sharing])
  const announced = useRef(new Set<string>())
  useEffect(() => {
    for (const p of current?.peers ?? []) {
      if (p.status !== 'pending' || announced.current.has(p.id)) continue
      announced.current.add(p.id)
      // En Linux avisa el propio motor, con botones para aceptar sin salir del juego.
      if (desktop?.engine === 'web') desktop.notify(`${p.name} quiere conectarse a tu PC`, 'Abre JoyJoy para aceptar o rechazar.')
    }
  }, [current?.peers])

  const logout = async () => {
    await thisPc.stop()
    await api('POST', 'logout')
    socket.close()
  }
  return (
    <div className="home">
      <header className="top">
        <div className="row"><Logo /><strong className="brand">JoyJoy</strong></div>
        <div className="row">
          {!online && <span className="warn" role="status">Reconectando…</span>}
          <span>{state.me.name} <span className="muted">@{state.me.username}</span></span>
          <button className="quiet" onClick={() => void logout()}>Salir</button>
        </div>
      </header>
      <main>
        <section aria-labelledby="mine">
          <h2 id="mine">{mine.length > 1 ? 'Tus PC' : 'Tu PC'}</h2>
          <ErrorText>{thisPc.error && `Este PC no quedó disponible: ${thisPc.error}`}</ErrorText>
          {mine.map((h) => <HostCard key={h.id} host={h} here={h.id === thisPc.id} friends={state.friends} />)}
          {!mine.length && !desktop && (
            <div className="card">
              <h3>Comparte tu pantalla desde la app</h3>
              <p className="muted">Desde el navegador puedes conectarte a tus amigos. Para que ellos se conecten a tu PC, abre JoyJoy instalado en ese PC e inicia sesión con esta misma cuenta.</p>
            </div>
          )}
        </section>
        <Friends state={state} />
      </main>
    </div>
  )
}

function HostCard({ host, here, friends }: { host: HostView; here: boolean; friends: FriendView[] }) {
  const [settings, setSettings] = useState(false)
  const pending = host.peers.filter((p) => p.status === 'pending')
  const inside = host.peers.filter((p) => p.status !== 'pending')
  const on = host.share === 'on'
  const command = (msg: Record<string, unknown>) => socket.send({ ...msg, hostId: host.id } as never)
  return (
    <article className="card host" data-live={on || undefined}>
      <header className="row spread">
        <div>
          <h3>{host.name}{here && <span className="tag">Este PC</span>}</h3>
          <p className="muted">
            {[host.platform && PLATFORM_NAMES[host.platform], !host.online ? 'Apagado o con JoyJoy cerrado' : on ? (host.video ?? 'Compartiendo') : 'Listo para compartir'].filter(Boolean).join(' · ')}
          </p>
        </div>
        <button className="quiet" onClick={() => setSettings(true)}>Ajustes</button>
      </header>

      {pending.map((p) => <Request key={p.id} peer={p} friend={friends.find((f) => f.id === p.userId)} command={command} />)}

      {host.online && (
        <div className="row wrap">
          {on
            ? <button className="danger" onClick={() => command({ t: 'share', on: false })}>Dejar de compartir</button>
            : <button className="primary big" disabled={host.share === 'starting'} onClick={() => command({ t: 'share', on: true })}>
                {host.share === 'starting' ? 'Elige la pantalla en ese PC…' : 'Compartir pantalla'}
              </button>}
          {!on && host.share === 'off' && host.platform === 'linux' && (
            <button className="quiet" onClick={() => command({ t: 'share', on: true, pick: true })}>Elegir otra pantalla</button>
          )}
          {on && !here && <button className="primary" onClick={() => go(`/play/${host.id}`)}>Conectarme</button>}
          {on && <InviteButton host={host} />}
          {on && host.seats.length + inside.flatMap((p) => p.slots).length > 0 && (
            <button title={`También con ${comboNames(host.settings.combo).join(' + ')} en cualquier mando`} onClick={() => command({ t: 'table' })}>Cambiar puestos</button>
          )}
        </div>
      )}
      <ErrorText>{host.error && `No se pudo compartir: ${host.error}.`}</ErrorText>
      {host.padProblem && <p className="warn">Tus amigos no podrán usar mandos en este PC. {host.padProblem}</p>}

      {here && thisPc.muted.length > 0 && <p className="muted">Tus amigos no oyen: {thisPc.muted.map((a) => a.name).join(', ')}</p>}

      {on && (
        <ul className="couch" aria-label="Quién está jugando">
          <li>
            {(host.seats.length ? host.seats : inside.some((p) => p.slots.includes(1)) ? [] : [1]).map((n) => <Seat key={n} n={n} />)}
            <span>{here ? 'Tú' : 'Quien está en el PC'}</span>
            {here && host.seats.length > 0 && <small className="muted">Tu mando entra al juego por JoyJoy: abre el juego después de compartir.</small>}
          </li>
          {inside.map((p) => <Player key={p.id} peer={p} command={command} />)}
          {!inside.length && <li className="muted">Aún no hay nadie más. Cuando alguien entre, aquí eliges qué puede usar y puedes sacarlo.</li>}
        </ul>
      )}
      {settings && <HostSettings host={host} here={here} onClose={() => setSettings(false)} />}
    </article>
  )
}

type Command = (msg: Record<string, unknown>) => void

function Request({ peer, friend, command }: { peer: PeerView; friend?: FriendView; command: Command }) {
  const [remember, setRemember] = useState(false)
  // Si ya elegiste otro acceso para este amigo, esa es la opción principal.
  const usual = PRESETS.some((p) => samePerms(p.perms, peer.perms)) ? [] : [{ name: 'Su acceso habitual', hint: summary(peer.perms), perms: peer.perms }]
  const decide = (accept: boolean, perms?: Perms) => command({ t: 'decide', peerId: peer.id, accept, perms, remember })
  return (
    <div className="request" role="alert">
      <h4>{peer.name} quiere entrar</h4>
      <div className="presets">
        {[...usual, ...PRESETS].map((p) => (
          <button key={p.name} className={samePerms(p.perms, peer.perms) ? 'primary' : ''} onClick={() => decide(true, p.perms)}><strong>{p.name}</strong><span>{p.hint}</span></button>
        ))}
      </div>
      <div className="row spread wrap">
        {friend
          ? <label className="check"><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />Dejarle entrar siempre</label>
          : <span className="muted">{peer.userId ? 'Entró con un enlace y no está entre tus amigos' : 'Entró con un enlace, sin cuenta'}</span>}
        <button className="quiet" onClick={() => decide(false)}>Rechazar</button>
      </div>
    </div>
  )
}

const summary = (perms: Perms) => {
  const on = PERMISSIONS.filter((p) => perms[p.key]).map((p) => p.name.toLowerCase())
  return on.length ? `Pantalla, ${on.join(', ')}` : 'Solo la pantalla'
}

function Player({ peer, command }: { peer: PeerView; command: Command }) {
  return (
    <li>
      {peer.slots.length ? peer.slots.map((n) => <Seat key={n} n={n} />) : <span className="seat empty" title="Sin mando">–</span>}
      <span className="grow">{peer.name}{peer.status === 'connecting' && <span className="muted"> conectando…</span>}</span>
      <button className="kick" onClick={() => command({ t: 'kick', peerId: peer.id })}>Sacar</button>
      <PermToggles label={`Permisos de ${peer.name}`} perms={peer.perms} onChange={(perms) => command({ t: 'perms', peerId: peer.id, perms })} />
    </li>
  )
}

function InviteButton({ host }: { host: HostView }) {
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const [run, error, busy] = useAction()
  const code = host.invites.at(-1)?.code
  const link = code && `${location.origin}/i/${code}`
  return (
    <>
      <button disabled={busy} onClick={() => void run(async () => { if (!code) await api('POST', `hosts/${host.id}/invites`); setOpen(true) })}>Invitar con enlace</button>
      <ErrorText>{error}</ErrorText>
      {open && link && (
        <Dialog title="Invitar con enlace" onClose={() => setOpen(false)}>
          <p>Quien lo abra podrá pedirte entrar desde su navegador, sin cuenta ni instalar nada. Tú decides si aceptas. Vence en 24 horas.</p>
          <input readOnly value={link} aria-label="Enlace de invitación" onFocus={(e) => e.target.select()} />
          {/^https?:\/\/(localhost|127\.)/.test(link) && <p className="warn">Este enlace solo funciona en este mismo PC, porque tu servidor es local. Para invitar por internet, el servidor necesita una dirección pública.</p>}
          <div className="row">
            <button className="primary" onClick={() => void navigator.clipboard.writeText(link).then(() => setCopied(true))}>{copied ? 'Copiado' : 'Copiar enlace'}</button>
            <button className="quiet" onClick={() => void run(async () => { setOpen(false); setCopied(false); await api('DELETE', `invites/${code}`) })}>Anular enlace</button>
          </div>
        </Dialog>
      )}
    </>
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

const COMBO = Object.entries(COMBO_BUTTONS) as [string, number][]

/** La combinación que abre la pantalla de puestos: se presiona en un mando o se marca a mano. */
function ComboPicker({ combo, onChange }: { combo: number; onChange: (combo: number) => void }) {
  const change = useRef(onChange)
  change.current = onChange
  useEffect(() => {
    let held = 0
    let frame = 0
    const look = () => {
      let now = 0
      for (const pad of navigator.getGamepads()) {
        if (!pad?.connected) continue
        const s = readPad(pad)
        now |= s.buttons | (s.lt > 100 ? COMBO_BUTTONS.LT : 0) | (s.rt > 100 ? COMBO_BUTTONS.RT : 0)
      }
      held |= now
      if (cleanCombo(held)) change.current(held)
      if (!now) held = 0
      frame = requestAnimationFrame(look)
    }
    look()
    return () => cancelAnimationFrame(frame)
  }, [])
  return (
    <>
      <p className="muted">Mantenerla medio segundo en cualquier mando tapa el juego y deja que cada uno elija su puesto. Presiónala ahora en tu mando o márcala aquí.</p>
      <div className="combo" role="group" aria-label="Combinación de botones">
        {COMBO.map(([name, bit]) => <button key={name} type="button" aria-pressed={!!(combo & bit)} onClick={() => onChange(combo ^ bit)}>{name}</button>)}
      </div>
      {!cleanCombo(combo) && <p className="warn">Elige al menos dos botones, para que no se abra jugando.</p>}
    </>
  )
}

const FORMATS = [
  { codec: 'h264', name: 'H.264', hint: 'el que reciben todos' },
  { codec: 'h265', name: 'H.265', hint: 'más nítido a la misma velocidad' },
  { codec: 'av1', name: 'AV1', hint: 'el más nítido' },
] as const

function HostSettings({ host, here, onClose }: { host: HostView; here: boolean; onClose: () => void }) {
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
  return (
    <Dialog title={`Ajustes de ${host.name}`} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <label>Nombre<input name="name" defaultValue={host.name} maxLength={32} required /></label>
        <label>Fluidez<select name="fps" defaultValue={s.fps}>{[30, 60, 120, 144].map((n) => <option key={n} value={n}>{n} FPS</option>)}</select></label>
        <label>Resolución<select name="maxHeight" defaultValue={s.maxHeight}>
          <option value={0}>La de tu pantalla</option>{[1440, 1080, 720].map((n) => <option key={n} value={n}>Hasta {n}p</option>)}
        </select></label>
        <label>Velocidad máxima (Mbps)<input name="mbps" type="number" min={2} max={80} step={1} defaultValue={Math.round(s.maxKbps / 1000)} required />
          <small>Por cada persona conectada. Si la red no da abasto, baja sola.</small></label>
        <label>Formato de video<select name="codec" defaultValue={s.codec}>
          {FORMATS.map(({ codec, name, hint }) => {
            const able = codec === 'h264' || !host.codecs.length || host.codecs.includes(codec)
            return <option key={codec} value={codec} disabled={!able && codec !== s.codec}>{name}: {able ? hint : 'tu tarjeta de video no lo codifica'}</option>
          })}
        </select><small>A quien no pueda recibirlo le llega en H.264. Rige para quien entre después de guardar.</small></label>
        <fieldset className="swap">
          <legend>Cambiar de puesto</legend>
          <ComboPicker combo={combo} onChange={setCombo} />
          {host.platform === 'linux' && (
            <label className="check"><input type="checkbox" name="ownPad" defaultChecked={s.ownPad} />Mi mando también cambia de puesto</label>
          )}
          <small className="muted">{host.platform === 'linux'
            ? 'Mientras compartes, tu mando entra al juego a través de uno virtual, así que comparte antes de abrir el juego. Si un juego te toma como jugador 2, apaga esta opción.'
            : 'En Windows se cambian de puesto tus amigos entre ellos; tu propio mando se queda en el 1.'}</small>
        </fieldset>
        {here && desktop?.audio && <SoundPicker muted={muted} onChange={setMuted} />}
        <ErrorText>{error}</ErrorText>
        <div className="row spread">
          <button className="primary" disabled={busy || !cleanCombo(combo)}>Guardar</button>
          <button type="button" className="quiet" disabled={busy} onClick={() => confirm(`¿Quitar «${host.name}» de tu cuenta? Se desconectará a quien esté jugando.`) && void remove()}>Quitar este PC</button>
        </div>
      </form>
    </Dialog>
  )
}

function Friends({ state }: { state: StateView }) {
  const [run, error, busy] = useAction()
  const [sent, setSent] = useState<string>()
  const [editing, setEditing] = useState<string>()
  const edited = state.friends.find((f) => f.id === editing)
  const add = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const form = e.currentTarget
    const username = String(new FormData(form).get('username')).replace(/^@/, '')
    setSent(undefined)
    void run(() => api('POST', 'friends', { username })).then((ok) => { if (ok) { form.reset(); setSent(username) } })
  }
  const rank = (f: StateView['friends'][number]) => (f.hosts.length ? 0 : f.online ? 1 : 2)
  return (
    <section aria-labelledby="friends">
      <h2 id="friends">Amigos</h2>
      {state.requests.filter((r) => r.incoming).map((r) => (
        <div className="card row spread wrap" key={r.id}>
          <span><strong>{r.name}</strong> <span className="muted">@{r.username}</span> quiere ser tu amigo</span>
          <span className="row">
            <button className="primary" onClick={() => void run(() => api('POST', `friends/${r.id}/accept`))}>Aceptar</button>
            <button className="quiet" onClick={() => void run(() => api('DELETE', `friends/${r.id}`))}>Ignorar</button>
          </span>
        </div>
      ))}
      <ul className="friends">
        {[...state.friends].sort((a, b) => rank(a) - rank(b)).map((f) => (
          <li key={f.id} data-rank={rank(f)}>
            <div className="row spread">
              <span><strong>{f.name}</strong> <span className="muted">@{f.username}</span></span>
              <span className="row">
                {!f.hosts.length && <span className="muted">{f.online ? 'En línea' : 'Desconectado'}</span>}
                <button aria-label={`Acceso de ${f.name}`} onClick={() => setEditing(f.id)}>Acceso</button>
              </span>
            </div>
            <p className="muted small">En tu PC: {summary(f.access.perms).toLowerCase()}{f.access.auto && <strong> · entra sin preguntar</strong>}</p>
            {f.hosts.map((h) => (
              <div className="row spread shared" key={h.id}>
                <span>{h.name} <span className="muted">{[h.platform && PLATFORM_NAMES[h.platform], h.busy ? 'jugando' : 'compartiendo'].filter(Boolean).join(' · ')}</span></span>
                <button className="primary" onClick={() => go(`/play/${h.id}`)}>Conectar</button>
              </div>
            ))}
          </li>
        ))}
        {!state.friends.length && <li className="muted">Cuando agregues a alguien, aquí verás si está compartiendo su pantalla y podrás conectarte.</li>}
      </ul>
      {edited && <FriendAccess key={edited.id} friend={edited} onClose={() => setEditing(undefined)} />}
      <form className="row add" onSubmit={add}>
        <input name="username" placeholder="Usuario de tu amigo" aria-label="Usuario de tu amigo" autoCapitalize="none" spellCheck={false} required />
        <button disabled={busy}>Agregar</button>
      </form>
      <ErrorText>{error}</ErrorText>
      {sent && !error && !state.friends.some((f) => f.username === sent) && <p className="muted" role="status">Solicitud enviada a @{sent}.</p>}
      {state.requests.filter((r) => !r.incoming).map((r) => (
        <p className="row spread muted" key={r.id}>Esperando respuesta de @{r.username}<button className="quiet" onClick={() => void run(() => api('DELETE', `friends/${r.id}`))}>Cancelar</button></p>
      ))}
    </section>
  )
}

/** Lo que un amigo puede hacer en tus PC, aunque ahora no esté conectado. */
function FriendAccess({ friend, onClose }: { friend: FriendView; onClose: () => void }) {
  const [access, setAccess] = useState<Access>(friend.access)
  const [run, error, busy] = useAction()
  const control = access.perms.keyboard || access.perms.mouse
  return (
    <Dialog title={`Acceso de ${friend.name}`} onClose={onClose}>
      <p className="muted">Qué puede usar cuando se conecta a cualquiera de tus PC. Si está conectado ahora, el cambio rige de inmediato.</p>
      <PermToggles label={`Permisos de ${friend.name}`} perms={access.perms} onChange={(perms) => setAccess({ ...access, perms })} />
      <label className="check"><input type="checkbox" checked={access.auto} onChange={(e) => setAccess({ ...access, auto: e.target.checked })} />Dejarle entrar siempre, sin preguntarme</label>
      {control && <p className="warn">{access.auto
        ? 'Podrá manejar tu PC en cualquier momento mientras compartas, aunque no estés mirando.'
        : 'Con teclado o mouse podrá usar tu PC como si estuviera sentado frente a él.'}</p>}
      <ErrorText>{error}</ErrorText>
      <div className="row spread wrap">
        <button className="primary" disabled={busy} onClick={() => void run(() => api('PUT', `friends/${friend.id}/access`, access)).then((ok) => ok && onClose())}>Guardar</button>
        <button className="quiet" disabled={busy} onClick={() => confirm(`¿Eliminar a ${friend.name} de tus amigos? Si está conectado, se desconectará.`) && void run(() => api('DELETE', `friends/${friend.id}`)).then((ok) => ok && onClose())}>Eliminar de mis amigos</button>
      </div>
    </Dialog>
  )
}
