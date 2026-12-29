import { type FormEvent, useState } from 'react'
import type { StateView } from '../../../server/src/types.ts'
import { api, socket } from '../lib/api.ts'
import { ErrorText, Logo, useAction } from './parts.tsx'

export function Login() {
  const [mode, setMode] = useState<'login' | 'register'>('login')
  const [run, error, busy] = useAction()
  const creating = mode === 'register'

  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const data = Object.fromEntries(new FormData(e.currentTarget))
    void run(async () => {
      await api('POST', mode, data)
      socket.close()
      socket.setState((await api<{ state: StateView }>('GET', 'state')).state)
      socket.open()
    })
  }
  return (
    <main className="center">
      <form className="card login" onSubmit={submit}>
        <div className="row"><Logo size={48} /><h1>JoyJoy</h1></div>
        <p className="muted">Juega con tus amigos como si estuvieran sentados a tu lado.</p>
        {creating && <label>Tu nombre<input name="name" maxLength={32} autoComplete="nickname" required /></label>}
        <label>Usuario<input name="username" autoComplete="username" autoCapitalize="none" spellCheck={false} required /></label>
        <label>Contraseña<input name="password" type="password" minLength={creating ? 8 : undefined} autoComplete={creating ? 'new-password' : 'current-password'} required /></label>
        <ErrorText>{error}</ErrorText>
        <button className="primary" disabled={busy}>{creating ? 'Crear cuenta' : 'Entrar'}</button>
        <button type="button" className="quiet" onClick={() => setMode(creating ? 'login' : 'register')}>
          {creating ? 'Ya tengo una cuenta' : 'Crear una cuenta'}
        </button>
      </form>
    </main>
  )
}
