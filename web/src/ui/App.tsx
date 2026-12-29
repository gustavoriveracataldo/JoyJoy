import { useEffect, useState, useSyncExternalStore } from 'react'
import type { StateView } from '../../../server/src/types.ts'
import { api, socket, useServer } from '../lib/api.ts'
import { desktop } from '../lib/desktop.ts'
import { thisPc } from '../lib/thispc.ts'
import { Home } from './Home.tsx'
import { Invite } from './Invite.tsx'
import { Login } from './Login.tsx'
import { Pair } from './Pair.tsx'
import { Play } from './Play.tsx'
import { ScreenPicker } from './ScreenPicker.tsx'

let listeners: (() => void)[] = []
export function go(path: string) {
  history.pushState(null, '', path)
  listeners.forEach((f) => f())
}
window.addEventListener('popstate', () => listeners.forEach((f) => f()))
const usePath = () =>
  useSyncExternalStore((f) => {
    listeners.push(f)
    return () => { listeners = listeners.filter((x) => x !== f) }
  }, () => location.pathname)

export function App() {
  const path = usePath()
  const { state } = useServer()
  const [boot, setBoot] = useState<'loading' | 'ready' | string>('loading')
  const [, page = '', arg = ''] = path.split('/')

  const load = () => {
    setBoot('loading')
    api<{ state: StateView | null }>('GET', 'state').then(({ state }) => {
      socket.setState(state)
      if (state) socket.open()
      setBoot('ready')
    }, (e: Error) => setBoot(e.message))
  }
  useEffect(load, [])
  // Este PC queda disponible apenas se inicia sesión en la app, esté en la pantalla que esté.
  const userId = state?.me.id
  useEffect(() => {
    if (desktop && userId) void thisPc.start(userId)
  }, [userId])

  let view
  if (boot === 'loading') view = <div className="center muted" role="status">Cargando…</div>
  else if (boot !== 'ready') {
    view = (
      <div className="center">
        <h1>No se pudo abrir JoyJoy</h1>
        <p className="muted">{boot}</p>
        <div className="row">
          <button className="primary" onClick={load}>Reintentar</button>
          {desktop && <button onClick={() => desktop!.changeServer()}>Cambiar servidor</button>}
        </div>
      </div>
    )
  } else if (page === 'play' && arg) view = <Play key={arg} hostId={arg} />
  else if (page === 'i' && arg) view = <Invite code={arg} />
  else if (!state) view = <Login />
  else if (page === 'pair') view = <Pair />
  else view = <Home state={state} />

  return <>{view}{desktop && <ScreenPicker />}</>
}
