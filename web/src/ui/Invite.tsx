import { type FormEvent, useEffect, useState } from 'react'
import { api, socket } from '../lib/api.ts'
import { go } from './App.tsx'
import { ErrorText, Logo, useAction } from './parts.tsx'

export function Invite({ code }: { code: string }) {
  const [info, setInfo] = useState<{ hostName: string; sharing: boolean; me?: string }>()
  const [failed, setFailed] = useState<string>()
  const [run, error, busy] = useAction()
  useEffect(() => {
    api<{ hostName: string; sharing: boolean; me?: string }>('GET', `invites/${encodeURIComponent(code)}`).then(setInfo, (e: Error) => setFailed(e.message))
  }, [code])

  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const name = new FormData(e.currentTarget).get('name')
    void run(async () => {
      const { hostId } = await api<{ hostId: string }>('POST', `invites/${encodeURIComponent(code)}`, { name })
      if (!info?.me) socket.close() // vuelve a abrirse ya con la identidad de invitado
      go(`/play/${hostId}`)
    })
  }
  if (failed) return <main className="center"><h1>No se puede entrar</h1><p className="muted">{failed}</p><button onClick={() => go('/')}>Ir al inicio</button></main>
  if (!info) return <main className="center muted" role="status">Abriendo invitación…</main>
  return (
    <main className="center">
      <form className="card login" onSubmit={submit}>
        <Logo size={48} />
        <h1>Te invitaron a jugar en «{info.hostName}»</h1>
        <p className="muted">
          {info.sharing ? 'Conecta tu mando y entra. No necesitas instalar nada.' : 'Todavía no está compartiendo su pantalla. Puedes esperar aquí y entrar cuando empiece.'}
        </p>
        {!info.me && <label>Tu nombre<input name="name" maxLength={24} autoComplete="nickname" autoFocus required /></label>}
        <ErrorText>{error}</ErrorText>
        <button className="primary" disabled={busy}>{info.me ? `Entrar como ${info.me}` : 'Entrar'}</button>
      </form>
    </main>
  )
}
