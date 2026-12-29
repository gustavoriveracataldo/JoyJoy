// Dibujos de mando sin letras: cada marca nombra sus botones a su manera, pero todas los ponen en el mismo sitio.
import type { ReactNode } from 'react'
import { BUTTON_NAMES, type ComboButton, comboNames } from '../lib/table.ts'
import { COMBO_BUTTONS } from '../../../server/src/types.ts'

const arrow = (turn: number) => <path d="M-9-29a4 4 0 0 1 4-4H5a4 4 0 0 1 4 4v14L0-6l-9-9z" transform={`translate(84 102) rotate(${turn})`} />
const face = (x: number, y: number) => <circle cx={236 + x} cy={102 + y} r="11.5" />
const stick = (x: number) => <><circle cx={x} cy="142" r="20" /><circle className="cap" cx={x} cy="142" r="12" /></>
// Vistos desde arriba: el superior es una píldora y el gatillo, detrás, una lengüeta. Del mismo ancho y centrados con la cruceta y los botones.
const RIGHT = 'matrix(-1 0 0 1 320 0)'
const bumper = (side?: string) => <path transform={side} d="M67 37h34a6 6 0 0 1 0 12H67a6 6 0 0 1 0-12z" />
const trigger = (side?: string) => <path transform={side} d="M65.500 31h37a4.500 4.500 0 0 0 4.500-5l-1.800-10C104 8 97 3 84 3S64 8 62.800 16L61 26a4.500 4.500 0 0 0 4.500 5z" />

const SHAPES: Record<ComboButton, ReactNode> = {
  LT: trigger(), RT: trigger(RIGHT), LB: bumper(), RB: bumper(RIGHT),
  Arriba: arrow(0), Derecha: arrow(90), Abajo: arrow(180), Izquierda: arrow(270),
  Y: face(0, -24), B: face(24, 0), A: face(0, 24), X: face(-24, 0),
  Select: <rect x="122" y="86" width="20" height="11" rx="5.5" />,
  Start: <rect x="178" y="86" width="20" height="11" rx="5.5" />,
  Guía: <circle cx="160" cy="91" r="9" />,
  L3: stick(126), R3: stick(194),
}
const BUTTONS = Object.entries(COMBO_BUTTONS) as [ComboButton, number][]

/**
 * Un mando genérico con botones iluminados. `held` marca los que se están presionando ahora.
 * Con `onToggle` cada botón se puede elegir en el dibujo.
 */
export function PadArt({ combo, held = 0, onToggle }: { combo: number; held?: number; onToggle?: (bit: number) => void }) {
  return (
    <svg className="pad-art" viewBox="0 0 320 226" role={onToggle ? 'group' : 'img'} aria-label={onToggle ? 'Combinación de botones' : comboNames(combo).join(' + ')}>
      <path className="shell" d="M82 58h156c34 0 50 22 58 62 8 38 15 98-17 100-25 2-32-34-50-48-6-5-13-6-21-6h-96c-8 0-15 1-21 6-18 14-25 50-50 48-32-2-25-62-17-100 8-40 24-62 58-62z" />
      {BUTTONS.map(([name, bit]) => (
        <g key={name} data-on={!!(combo & bit) || undefined} data-held={!!(held & bit) || undefined}
          {...(onToggle && {
            role: 'button', tabIndex: 0, 'aria-label': BUTTON_NAMES[name], 'aria-pressed': !!(combo & bit), onClick: () => onToggle(bit),
            onKeyDown: (e) => {
              if (e.key !== 'Enter' && e.key !== ' ') return
              e.preventDefault()
              onToggle(bit)
            },
          })}>
          {onToggle && <title>{BUTTON_NAMES[name]}</title>}
          {SHAPES[name]}
        </g>
      ))}
    </svg>
  )
}

/** El rombo de botones de la derecha, con uno relleno: se reconoce por su posición. */
export const FaceIcon = ({ button }: { button: 'A' | 'B' }) => (
  <svg className="key-icon" viewBox="0 0 48 48" aria-hidden="true">
    {([['Y', 24, 10], ['B', 38, 24], ['A', 24, 38], ['X', 10, 24]] as const).map(([name, x, y]) => <circle key={name} cx={x} cy={y} r="7.5" data-on={name === button || undefined} />)}
  </svg>
)
export const StickIcon = () => (
  <svg className="key-icon" viewBox="0 0 48 48" aria-hidden="true">
    <circle cx="24" cy="24" r="10" data-on /><path d="m8 17-6 7 6 7M40 17l6 7-6 7" />
  </svg>
)

/** El mando de un jugador: en contorno mientras elige y relleno cuando confirma. */
export const PlayerPad = ({ solid }: { solid: boolean }) => (
  <svg className="player-pad" viewBox="0 0 24 18" aria-hidden="true" data-solid={solid || undefined}>
    <path d="M7.500 2h9a5 5 0 0 1 4.900 4l.8 6.200a2.300 2.300 0 0 1-4 2L16 11.500H8l-2.200 2.700a2.300 2.300 0 0 1-4-2L2.600 6a5 5 0 0 1 4.900-4z" />
    <path className="mark" d="M8 5v3M6.500 6.500h3M15.500 7.200h.01M17.500 5.800h.01" />
  </svg>
)
