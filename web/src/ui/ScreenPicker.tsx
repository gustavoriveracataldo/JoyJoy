import { useSyncExternalStore } from 'react'
import { thisPc } from '../lib/thispc.ts'
import { Dialog } from './parts.tsx'

export function ScreenPicker() {
  useSyncExternalStore(thisPc.subscribe, () => thisPc.version)
  const { picking } = thisPc
  if (!picking) return null
  return (
    <Dialog title="¿Qué pantalla quieres compartir?" onClose={() => picking.choose(undefined)}>
      <div className="screens">
        {picking.screens.map((s) => (
          <button key={s.id} onClick={() => picking.choose(s.id)}><img src={s.thumb} alt="" /><span>{s.name}</span></button>
        ))}
      </div>
    </Dialog>
  )
}
