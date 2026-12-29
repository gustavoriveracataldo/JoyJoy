import { type ReactNode, useEffect, useRef, useState } from 'react'
import type { Perms, Platform } from '../../../server/src/types.ts'

export const Logo = ({ size = 32 }: { size?: number }) => <img src="/icon.svg" width={size} height={size} alt="" />

export const PLATFORM_NAMES: Record<Platform, string> = { linux: 'Linux', windows: 'Windows' }

/** Insignia de jugador: el mismo color identifica a la persona en toda la app. */
export const Seat = ({ n }: { n: number }) => <span className="seat" data-seat={n}>P{n}</span>

const icon = (path: ReactNode) => <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{path}</svg>

export const PERMISSIONS: { key: keyof Perms; name: string; icon: ReactNode }[] = [
  { key: 'audio', name: 'Sonido', icon: icon(<><path d="M4 9.500v5h3.500L12 18.500v-13L7.500 9.500z" /><path d="M15.500 9a4.200 4.200 0 0 1 0 6M18 6.500a8 8 0 0 1 0 11" /></>) },
  { key: 'gamepad', name: 'Mando', icon: icon(<><path d="M7.500 7h9a5 5 0 0 1 4.900 4l.8 4.200a2.300 2.300 0 0 1-4 2L16 15H8l-2.200 2.200a2.300 2.300 0 0 1-4-2L2.600 11a5 5 0 0 1 4.900-4z" /><path d="M8 9.500v3M6.500 11h3M15.500 11h.01M17.500 11h.01" /></>) },
  { key: 'keyboard', name: 'Teclado', icon: icon(<><rect x="2.500" y="6" width="19" height="12" rx="2.500" /><path d="M6.500 10h.01M10 10h.01M14 10h.01M17.500 10h.01M8 14h8" /></>) },
  { key: 'mouse', name: 'Mouse', icon: icon(<><rect x="6.500" y="3" width="11" height="18" rx="5.500" /><path d="M12 7v3.500" /></>) },
]
export const samePerms = (a: Perms, b: Perms) => PERMISSIONS.every((p) => a[p.key] === b[p.key])

/** Un interruptor por cada cosa que alguien puede usar en este PC. */
export const PermToggles = ({ label, perms, onChange }: { label: string; perms: Perms; onChange: (p: Perms) => void }) => (
  <div className="perms" role="group" aria-label={label}>
    {PERMISSIONS.map((p) => (
      <button key={p.key} type="button" role="switch" aria-checked={perms[p.key]} onClick={() => onChange({ ...perms, [p.key]: !perms[p.key] })}>
        {p.icon}{p.name}<i aria-hidden="true" />
      </button>
    ))}
  </div>
)

/** Ejecuta una acción y muestra su error al lado del control que la causó. */
export function useAction(): [run: (f: () => Promise<unknown>) => Promise<boolean>, error: string | undefined, busy: boolean] {
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const run = async (f: () => Promise<unknown>) => {
    setError(undefined)
    setBusy(true)
    try {
      await f()
      return true
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      return false
    } finally {
      setBusy(false)
    }
  }
  return [run, error, busy]
}

export const ErrorText = ({ children }: { children?: ReactNode }) => (children ? <p className="error" role="alert">{children}</p> : null)

export function Dialog({ title, wide, onClose, children }: { title: string; wide?: boolean; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current!
    d.showModal()
    return () => d.close()
  }, [])
  return (
    <dialog ref={ref} aria-label={title} data-wide={wide} onCancel={(e) => { e.preventDefault(); onClose() }} onClick={(e) => e.target === ref.current && onClose()}>
      <div className="dialog-body">
        <header className="row spread"><h2>{title}</h2><button className="quiet" onClick={onClose}>Cerrar</button></header>
        {children}
      </div>
    </dialog>
  )
}
