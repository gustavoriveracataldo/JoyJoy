import { type FormEvent, useState } from 'react'
import { api } from '../lib/api.ts'
import { go } from './App.tsx'
import { ErrorText, useAction } from './parts.tsx'

export function Pair() {
  const [code, setCode] = useState(new URLSearchParams(location.search).get('code') ?? '')
  const [name, setName] = useState<string>()
  const [run, error, busy] = useAction()
  const submit = (e: FormEvent) => {
    e.preventDefault()
    void run(async () => {
      if (name === undefined) return setName((await api<{ name: string }>('POST', 'pair/check', { code })).name)
      await api('POST', 'pair/approve', { code })
      go('/')
    })
  }
  return (
    <main className="center">
      <form className="card login" onSubmit={submit}>
        <h1>Vincular un PC</h1>
        {name === undefined
          ? <label>Código que muestra ese PC<input className="code" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} placeholder="ABCD-2345" required /></label>
          : <p>Vas a vincular <strong>«{name}»</strong> con tu cuenta. Hazlo solo si tú acabas de pedir este código en ese PC.</p>}
        <ErrorText>{error}</ErrorText>
        <div className="row">
          <button className="primary" disabled={busy}>{name === undefined ? 'Continuar' : 'Vincular este PC'}</button>
          <button type="button" className="quiet" onClick={() => go('/')}>Cancelar</button>
        </div>
      </form>
    </main>
  )
}
