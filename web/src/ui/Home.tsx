import { type FormEvent, Fragment, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Access, FriendView, HostView, PeerView, Perms, StateView } from '../../../server/src/types.ts'
import { api, socket, useServer } from '../lib/api.ts'
import { desktop } from '../lib/desktop.ts'
import { thisPc } from '../lib/thispc.ts'
import { go } from './App.tsx'
import { ICONS, IconButton } from './icons.tsx'
import { Dialog, ErrorText, OwnPad, PERMISSIONS, PermToggles, PLATFORM_NAMES, Seat, useAction, Wordmark } from './parts.tsx'
import { HostSettings } from './Settings.tsx'

export function Home({ state }: { state: StateView }) {
  const { online } = useServer()
  useSyncExternalStore(thisPc.subscribe, () => thisPc.version)
  const mine = [...state.hosts].sort((a, b) => Number(b.id === thisPc.id) - Number(a.id === thisPc.id) || Number(b.online) - Number(a.online))
  const current = desktop && state.hosts.find((h) => h.id === thisPc.id)

  // La app sigue en la bandeja mientras se comparte, y avisa cuando alguien quiere entrar.
  const sharing = current?.share === 'on'
  const busy = !!current?.peers.some((p) => p.status === 'connected')
  useEffect(() => desktop?.setSharing(sharing, busy), [sharing, busy])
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
        <Wordmark className="brand" />
        <div className="row">
          {!online && <span className="warn" role="status">Reconectando…</span>}
          <span>{state.me.name} <span className="muted">@{state.me.username}</span></span>
          <IconButton icon="leave" name="Cerrar sesión" className="quiet" onClick={() => void logout()} />
        </div>
      </header>
      <main>
        <section aria-labelledby="mine">
          <h2 id="mine">{mine.length > 1 ? 'Tus PC' : 'Tu PC'}</h2>
          <ErrorText>{thisPc.error && `Este PC no quedó disponible: ${thisPc.error}`}</ErrorText>
          {mine.map((h) => <HostCard key={h.id} host={h} here={h.id === thisPc.id} me={state.me.name} />)}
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

function HostCard({ host, here, me }: { host: HostView; here: boolean; me: string }) {
  const [settings, setSettings] = useState(false)
  const inside = host.peers.filter((p) => p.status !== 'pending')
  const on = host.share === 'on'
  const seated = on && host.seats.length + inside.flatMap((p) => p.slots).length > 0
  const command = (msg: Record<string, unknown>) => socket.send({ ...msg, hostId: host.id } as never)
  const own = host.seats.length ? host.seats : inside.some((p) => p.slots.includes(1)) ? [] : [1]
  // En orden de puesto; al final, quien solo mira.
  const rows = [
    {
      key: 'own', seats: own, row: (
        <li>
          <Seats of={own} />
          <span className="grow">{me}</span>
          {host.seats.length > 0 && <div className="tools own">{here && <Reminder />}<OwnPad host={host.id} /></div>}
        </li>
      ),
    },
    ...inside.map((p) => ({ key: p.id, seats: p.slots, row: <Player peer={p} command={command} /> })),
  ].sort((a, b) => Math.min(9, ...a.seats) - Math.min(9, ...b.seats))
  return (
    <article className="card host" data-live={on || undefined}>
      <header className="row spread wrap">
        <div>
          <h3>{host.name}{here && <span className="tag">Este PC</span>}</h3>
          <p className="muted status">
            <span className="dot" data-online={on || undefined} aria-hidden="true" />
            {[host.platform && PLATFORM_NAMES[host.platform], !host.online ? 'Apagado o con JoyJoy cerrado' : on ? (host.video ?? 'Compartiendo') : 'Listo para compartir'].filter(Boolean).join(' · ')}
          </p>
        </div>
        <div className="tools">
          {on && !here && <IconButton icon="play" name="Conectarme" className="primary" onClick={() => go(`/play/${host.id}`)} />}
          {on && <InviteButton host={host} main={here} />}
          {seated && <IconButton icon="swap" name="Cambiar puestos" onClick={() => command({ t: 'table' })} />}
          {host.online && host.share === 'off' && host.platform === 'linux' && (
            <IconButton icon="screens" name="Elegir otra pantalla" onClick={() => command({ t: 'share', on: true, pick: true })} />
          )}
          <IconButton icon="settings" name="Ajustes" onClick={() => setSettings(true)} />
          {on && <IconButton icon="stop" name="Dejar de compartir" className="kick" onClick={() => command({ t: 'share', on: false })} />}
          {host.online && !on && (
            <button className="primary row" disabled={host.share === 'starting'} onClick={() => command({ t: 'share', on: true })}>
              {ICONS.share}{host.share === 'starting' ? 'Eligiendo pantalla…' : 'Compartir pantalla'}
            </button>
          )}
        </div>
      </header>

      <ErrorText>{host.error && `No se pudo compartir: ${host.error}.`}</ErrorText>
      {host.padProblem && <PadProblem host={host} here={here} />}

      {on && (
        <ul className="couch" aria-label="Quién está jugando" data-guests={inside.length > 0 || undefined}>
          {rows.map(({ key, row }) => <Fragment key={key}>{row}</Fragment>)}
        </ul>
      )}
      {settings && <HostSettings host={host} here={here} onClose={() => setSettings(false)} />}
    </article>
  )
}

/** Se quita solo cuando el PC avisa que ya puede. */
function PadProblem({ host, here }: { host: HostView; here: boolean }) {
  const [run, error, busy] = useAction()
  const allow = here && host.platform === 'linux' && desktop?.allowPads
  return (
    <div className="pads">
      <p className="warn">Tus amigos no podrán usar mandos en {here ? 'este' : 'ese'} PC. {host.padProblem}</p>
      {allow && (
        <button className="primary" disabled={busy} onClick={() => void run(async () => {
          const problem = await allow()
          if (problem) throw new Error(problem)
        })}>{busy ? 'Activando…' : 'Activar mandos'}</button>
      )}
      <ErrorText>{error}</ErrorText>
    </div>
  )
}

type Command = (msg: Record<string, unknown>) => void

/** Aparece encima al empezar a compartir y después queda guardado en su icono. */
function Reminder() {
  const [open, setOpen] = useState(true)
  useEffect(() => {
    const timer = setTimeout(() => setOpen(false), 10_000)
    return () => clearTimeout(timer)
  }, [])
  return (
    <div className="tip">
      <IconButton icon="info" name="Sobre tu mando" aria-expanded={open} onClick={() => setOpen(!open)} />
      {open && <p role="status" onClick={() => setOpen(false)}>Abre el juego después de compartir, o no verá tu mando.</p>}
    </div>
  )
}

/** Alguien espera para entrar. Lo que podrá usar ya está decidido en sus ajustes. */
function Request({ peer, host, friend }: { peer: PeerView; host: HostView; friend: boolean }) {
  const decide = (accept: boolean) => socket.send({ t: 'decide', hostId: host.id, peerId: peer.id, accept })
  return (
    <div className="card row request" role="alert">
      <p className="grow"><strong>{peer.name}</strong> quiere entrar{!friend && <small className="muted">{peer.userId ? 'Llegó con un enlace y no es tu amigo' : 'Llegó con un enlace, sin cuenta'}</small>}</p>
      <IconButton icon="check" name={`Aceptar a ${peer.name}`} className="primary" onClick={() => decide(true)} />
      <IconButton icon="close" name={`Rechazar a ${peer.name}`} className="quiet" onClick={() => decide(false)} />
    </div>
  )
}

const summary = (perms: Perms) => {
  const on = PERMISSIONS.filter((p) => perms[p.key]).map((p) => p.name.toLowerCase())
  return on.length ? `Pantalla, ${on.join(', ')}` : 'Solo la pantalla'
}

const Seats = ({ of }: { of: number[] }) => (of.length ? of.map((n) => <Seat key={n} n={n} />) : <span className="seat empty" title="Sin mando">–</span>)

function Player({ peer, command }: { peer: PeerView; command: Command }) {
  return (
    <li>
      <Seats of={peer.slots} />
      <span className="grow">{peer.name}{peer.status === 'connecting' && <span className="muted"> conectando…</span>}</span>
      <div className="tools">
        <PermToggles label={`Permisos de ${peer.name}`} perms={peer.perms} peer={peer.id} onChange={(perms) => command({ t: 'perms', peerId: peer.id, perms })} />
        <IconButton icon="kick" name={`Sacar a ${peer.name}`} className="kick" onClick={() => command({ t: 'kick', peerId: peer.id })} />
      </div>
    </li>
  )
}

function InviteButton({ host, main }: { host: HostView; main: boolean }) {
  const [open, setOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const [run, error, busy] = useAction()
  const code = host.invites.at(-1)?.code
  const link = code && `${location.origin}/i/${code}`
  return (
    <>
      <IconButton icon="link" name="Invitar con enlace" className={main ? 'primary' : ''} disabled={busy} onClick={() => void run(async () => { if (!code) await api('POST', `hosts/${host.id}/invites`); setOpen(true) })} />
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
      {state.hosts.flatMap((h) => h.peers.filter((p) => p.status === 'pending').map((p) => <Request key={p.id} peer={p} host={h} friend={state.friends.some((f) => f.id === p.userId)} />))}
      {state.requests.filter((r) => r.incoming).map((r) => (
        <div className="card row spread wrap" key={r.id}>
          <span><strong>{r.name}</strong> <span className="muted">@{r.username}</span> quiere ser tu amigo</span>
          <span className="row">
            <IconButton icon="check" name={`Aceptar a ${r.name}`} className="primary" onClick={() => void run(() => api('POST', `friends/${r.id}/accept`))} />
            <IconButton icon="close" name={`Ignorar a ${r.name}`} className="quiet" onClick={() => void run(() => api('DELETE', `friends/${r.id}`))} />
          </span>
        </div>
      ))}
      <ul className="friends">
        {[...state.friends].sort((a, b) => rank(a) - rank(b)).map((f) => (
          <li key={f.id} data-rank={rank(f)}>
            <div className="row spread">
              <span className="row">
                <span className="dot" role="img" data-online={f.online || undefined} aria-label={f.online ? 'En línea' : 'Desconectado'} title={f.online ? 'En línea' : 'Desconectado'} />
                <span><strong>{f.name}</strong> <span className="muted">@{f.username}</span></span>
                {f.access.auto && <span className="auto" role="img" aria-label="Entra sin preguntar" title="Entra a tu PC sin preguntar">{ICONS.open}</span>}
              </span>
              <IconButton icon="settings" name={`Acceso de ${f.name}`} className="quiet" onClick={() => setEditing(f.id)} />
            </div>
            {f.hosts.map((h) => (
              <div className="row spread shared" key={h.id}>
                <span>{h.name} <span className="muted">{[h.platform && PLATFORM_NAMES[h.platform], h.busy ? 'jugando' : 'compartiendo'].filter(Boolean).join(' · ')}</span></span>
                <IconButton icon="play" name={`Conectar con ${h.name}`} className="primary" onClick={() => go(`/play/${h.id}`)} />
              </div>
            ))}
          </li>
        ))}
        {!state.friends.length && <li className="muted">Cuando agregues a alguien, aquí verás si está compartiendo su pantalla y podrás conectarte.</li>}
      </ul>
      {edited && <FriendAccess key={edited.id} friend={edited} onClose={() => setEditing(undefined)} />}
      <form className="row add" onSubmit={add}>
        <input name="username" placeholder="Usuario de tu amigo" aria-label="Usuario de tu amigo" autoCapitalize="none" spellCheck={false} required />
        <IconButton icon="add" name="Agregar amigo" className="primary" type="submit" disabled={busy} />
      </form>
      <ErrorText>{error}</ErrorText>
      {sent && !error && !state.friends.some((f) => f.username === sent) && <p className="muted" role="status">Solicitud enviada a @{sent}.</p>}
      {state.requests.filter((r) => !r.incoming).map((r) => (
        <p className="row spread muted" key={r.id}>Esperando respuesta de @{r.username}<IconButton icon="close" name={`Cancelar la solicitud a ${r.username}`} className="quiet" onClick={() => void run(() => api('DELETE', `friends/${r.id}`))} /></p>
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
      <div className="row wrap">
        <PermToggles label={`Permisos de ${friend.name}`} perms={access.perms} onChange={(perms) => setAccess({ ...access, perms })} />
        <span className="muted" role="status">{summary(access.perms)}</span>
      </div>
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
