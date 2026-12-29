import { type CSSProperties, type ReactNode, useEffect, useState } from 'react'
import type { TableState } from '../lib/table.ts'
import { FaceIcon, PadArt, PlayerPad, StickIcon } from './Pad.tsx'

type Player = TableState['players'][number]

/** Dónde va cada mando: debajo de su puesto y, si coinciden varios, lado a lado en dos filas como mucho. */
function spot(p: Player, { players, seats }: TableState): CSSProperties {
  const here = players.filter((o) => o.at === p.at)
  const wide = here.length > 1 ? Math.max(2, Math.ceil(here.length / 2)) : 1
  const row = Math.floor(here.indexOf(p) / wide)
  const inRow = Math.min(wide, here.length - row * wide)
  const shift = (here.indexOf(p) - row * wide - (inRow - 1) / 2) / wide
  return { '--x': (seats.indexOf(p.at) + 0.5 + shift) / seats.length, '--row': row, '--share': 1 / wide } as CSSProperties
}
const list = new Intl.ListFormat('es')

const Key = ({ icon, children }: { icon: ReactNode; children: ReactNode }) => <li>{icon}<span>{children}</span></li>

/** Tapa el juego: cada mando se mueve entre los puestos y confirma. `owner` es cómo llamar a quien comparte si no se sabe su nombre. */
export function Table({ table, owner, onClose }: { table: TableState; owner: string; onClose: () => void }) {
  const { players, seats, done } = table
  const name = (p: Player) => p.name || owner || 'Jugador'
  const several = (p: Player) => players.filter((o) => o.name === p.name).length > 1
  const waiting = players.filter((p) => !p.ready && !p.away)
  const here = players.filter((p) => !p.away)
  const alone = here.length < 2
  const by = table.by || owner
  let status = by ? `${by} pidió cambiar de puesto` : 'El juego espera'
  const shared = seats.map((n) => ({ n, who: players.filter((p) => p.at === n && !p.away) })).find(({ who }) => who.length > 1)
  if (done && alone) status = `Ahora juegas como P${here[0]?.at ?? 1}`
  else if (done) status = shared ? `${list.format(shared.who.map(name))} manejan P${shared.n} entre los dos` : 'Cada mando ya controla su nuevo puesto'
  else if (alone) status = 'Puedes jugar como cualquiera de ellos y volver cuando quieras'
  else if (waiting.length < players.length) {
    const who = [...new Set(waiting.map(name))]
    status = `${who.length > 1 ? 'Faltan' : 'Falta'} ${list.format(who)}`
    const same = waiting.find((p) => players.some((o) => o.ready && o.at === p.at))
    if (same) status += `. Si ${name(same)} confirma en P${same.at}, lo comparten`
  }
  return (
    <div className="table" role="dialog" aria-label="Cambiar de puesto" data-done={done || undefined}>
      <header>
        <h1>{done ? 'Listo, a jugar' : 'Elige tu puesto'}</h1>
        <p className="muted" role="status">{status}</p>
      </header>

      <div className="seats" style={{ '--seats': seats.length, '--rows': players.length > 2 ? 2 : 1 } as CSSProperties}>
        <ol>{seats.map((n) => <li key={n} data-seat={n} data-taken={players.some((p) => p.ready && p.at === n) || undefined}>P{n}</li>)}</ol>
        <ul>
          {players.map((p) => (
            <li key={p.id} className="player" style={spot(p, table)} data-seat={p.at} data-ready={p.ready || undefined} data-away={p.away || undefined}>
              <PlayerPad solid={p.ready} />
              <strong>{name(p)}</strong>
              {(p.away || several(p)) && <small>{p.away ? 'se fue' : `mando ${p.pad + 1}`}</small>}
            </li>
          ))}
        </ul>
      </div>

      <footer>
        <ul className="keys">
          <Key icon={<StickIcon />}>Moverte</Key>
          <Key icon={<FaceIcon button="A" />}>Confirmar</Key>
          <Key icon={<FaceIcon button="B" />}>Deshacer</Key>
          <Key icon={<PadArt combo={table.combo} />}>Mantén para salir</Key>
        </ul>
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
