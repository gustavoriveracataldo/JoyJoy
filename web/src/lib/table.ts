// La mesa: la pantalla donde cada mando elige su puesto. Las reglas están en native/src/input/pads.rs.
import { COMBO_BUTTONS } from '../../../server/src/types.ts'

export interface TablePlayer {
  id: number; name: string
  /** Cuál de sus mandos es, desde 0. */
  pad: number
  /** Puesto que tiene en el juego y puesto donde está su ficha. */
  seat: number; at: number
  ready: boolean; away: boolean
}
export interface TableState { open: true; done: boolean; by: string; combo: number; seats: number[]; players: TablePlayer[]; note?: string | null }

export type ComboButton = keyof typeof COMBO_BUTTONS
/** Por su sitio en el mando y no por su letra, que cambia con la marca. */
export const BUTTON_NAMES: Record<ComboButton, string> = {
  LB: 'Superior izquierdo', RB: 'Superior derecho', LT: 'Gatillo izquierdo', RT: 'Gatillo derecho',
  Select: 'Central izquierdo', Start: 'Central derecho', Guía: 'Central del medio', L3: 'Clic del stick izquierdo', R3: 'Clic del stick derecho',
  A: 'Botón de abajo', B: 'Botón de la derecha', X: 'Botón de la izquierda', Y: 'Botón de arriba',
  Arriba: 'Cruceta arriba', Abajo: 'Cruceta abajo', Izquierda: 'Cruceta izquierda', Derecha: 'Cruceta derecha',
}
export const comboNames = (combo: number) =>
  (Object.entries(COMBO_BUTTONS) as [ComboButton, number][]).filter(([, bit]) => combo & bit).map(([name]) => BUTTON_NAMES[name])

/** Puente de la ventana que tapa la pantalla del PC que comparte. */
export interface TableWindow { onState(listener: (state: TableState | { open: false }) => void): void; close(): void }
declare global {
  interface Window { joyjoyTable?: TableWindow }
}
