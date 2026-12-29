import { type ReactNode, useEffect, useRef, useState } from 'react'
import type { Perms, Platform } from '../../../server/src/types.ts'
import { useActive } from '../lib/active.ts'
import { ICONS, IconButton } from './icons.tsx'

export const Logo = ({ size = 32 }: { size?: number }) => <img src="/icon.svg" width={size} height={size} alt="" />

/** El logo con el nombre. */
export const Wordmark = ({ className }: { className?: string }) => <img className={className} src="/logo.svg" width={436} height={110} alt="JoyJoy" />

export const PLATFORM_NAMES: Record<Platform, string> = { linux: 'Linux', windows: 'Windows' }

/** Insignia de jugador: el mismo color identifica a la persona en toda la app. */
export const Seat = ({ n }: { n: number }) => <span className="seat" data-seat={n}>P{n}</span>

export const PERMISSIONS: { key: keyof Perms; name: string }[] = [
  { key: 'audio', name: 'Sonido' }, { key: 'gamepad', name: 'Mando' }, { key: 'keyboard', name: 'Teclado' }, { key: 'mouse', name: 'Mouse' },
]

/**
 * Un icono por cada cosa que alguien puede usar en este PC: tachado si está bloqueado.
 * Con `peer` se enciende mientras esa persona lo está usando, así se nota si sus botones llegan.
 */
export function PermToggles({ label, perms, peer = '', onChange }: { label: string; perms: Perms; peer?: string; onChange: (p: Perms) => void }) {
  const active = useActive(peer)
  return (
    <div className="perms" role="group" aria-label={label}>
      {PERMISSIONS.map(({ key, name }) => {
        const using = perms[key] && key !== 'audio' && active?.[key]
        return (
          <button key={key} type="button" role="switch" aria-checked={perms[key]} aria-label={name} data-active={using || undefined}
            title={`${name}: ${using ? 'lo está usando' : perms[key] ? 'permitido' : 'bloqueado'}`} onClick={() => onChange({ ...perms, [key]: !perms[key] })}>
            {ICONS[key]}
          </button>
        )
      })}
    </div>
  )
}

/** El mando de quien comparte, que se enciende igual que el de sus amigos. */
export function OwnPad({ host }: { host: string }) {
  const using = useActive(host)?.gamepad
  return <span className="light" role="img" aria-label="Tu mando" title={using ? 'Tu mando está enviando' : 'Tu mando: presiona algo para probarlo'} data-active={using || undefined}>{ICONS.gamepad}</span>
}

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
        <header className="row spread"><h2>{title}</h2><IconButton icon="close" name="Cerrar" className="quiet" onClick={onClose} /></header>
        {children}
      </div>
    </dialog>
  )
}
