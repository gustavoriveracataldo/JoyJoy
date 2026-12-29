import { type CSSProperties, useEffect, useState } from 'react'
import { comboNames, type TableState } from '../lib/table.ts'
import { PERMISSIONS } from './parts.tsx'

const PAD = PERMISSIONS.find((p) => p.key === 'gamepad')!.icon

/** Tapa el juego: cada mando mueve su ficha entre los puestos y confirma. `owner` es cómo llamar a quien comparte si no se sabe su nombre. */
export function Table({ table, owner, onClose }: { table: TableState; owner: string; onClose: () => void }) {
  const { players, seats, done } = table
  const count = (name: string) => players.filter((p) => p.name === name).length
  const label = (p: TableState['players'][number]) => `${p.you ? 'Tú' : p.name || owner}${count(p.name) > 1 ? ` · mando ${p.pad + 1}` : ''}`
  const waiting = players.filter((p) => !p.ready && !p.away)
  const alone = players.length < 2
  const title = done ? 'Listo, a jugar' : alone ? 'Falta alguien con quien cambiar' : '¿Quién juega en qué puesto?'
  const by = table.by || owner
  let status = by ? `${by} pidió cambiar de puesto. El juego espera.` : 'El juego espera mientras eligen.'
  if (done) status = 'Cada mando ya controla su nuevo puesto.'
  else if (alone) status = 'Cuando haya otro mando conectado podrán intercambiarse los puestos.'
  else if (waiting.length < players.length) status = `Falta que ${waiting.length === 1 ? 'confirme' : 'confirmen'}: ${waiting.map(label).join(', ')}`
  return (
    <div className="table" role="dialog" aria-label="Cambiar de puesto" data-done={done || undefined}>
      <header>
        <h1>{title}</h1>
        <p className="muted" role="status">{status}</p>
      </header>

      <div className="seats" style={{ '--seats': seats.length } as CSSProperties}>
        <ol className="columns">
          {seats.map((n) => <li key={n} data-seat={n} data-taken={players.some((p) => p.ready && p.at === n) || undefined}><b>P{n}</b></li>)}
        </ol>
        <ul className="tokens">
          {players.map((p) => (
            <li key={p.id} style={{ '--at': seats.indexOf(p.at) } as CSSProperties}>
              <span className="token" data-seat={p.at} data-ready={p.ready || undefined} data-you={p.you || undefined} data-away={p.away || undefined}>
                {PAD}<span className="who">{label(p)}</span>
                <small>{p.away ? 'se fue' : p.ready ? 'listo' : ''}</small>
              </span>
            </li>
          ))}
        </ul>
      </div>

      <footer>
        <p className="keys"><kbd>Stick</kbd> moverte <kbd>A</kbd> confirmar <kbd>B</kbd> volver</p>
        <p className="muted">
          {alone ? 'Para cerrar, confirma con A' : 'Se cierra cuando todos confirman'} o manteniendo {comboNames(table.combo).map((n, i) => <span key={n}>{i > 0 && ' + '}<kbd>{n}</kbd></span>)}
        </p>
        {table.note && <p className="warn">{table.note}</p>}
        <button className="quiet" onClick={onClose}>Volver al juego</button>
      </footer>
    </div>
  )
}

/** Contenido de la ventana que la app abre sobre el juego. */
export function TableWindow() {
  const [table, setTable] = useState<TableState>()
  useEffect(() => window.joyjoyTable?.onState((s) => setTable(s.open ? s : undefined)), [])
  return table ? <Table table={table} owner="" onClose={() => window.joyjoyTable?.close()} /> : null
}
