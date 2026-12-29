// La mesa: la pantalla donde cada mando elige su puesto. Las reglas están en native/src/input/pads.rs.
import { COMBO_BUTTONS } from '../../../server/src/types.ts'

export interface TablePlayer {
  id: number; name: string
  /** Cuál de sus mandos es, desde 0. */
  pad: number
  /** Puesto que tiene en el juego y puesto donde está su ficha. */
  seat: number; at: number
  ready: boolean; away: boolean; you: boolean
}
export interface TableState { open: true; done: boolean; by: string; combo: number; seats: number[]; players: TablePlayer[]; note?: string | null }

export const comboNames = (combo: number) => Object.entries(COMBO_BUTTONS).filter(([, bit]) => combo & bit).map(([name]) => name)

/** Puente de la ventana que tapa la pantalla del PC que comparte. */
export interface TableWindow { onState(listener: (state: TableState | { open: false }) => void): void; close(): void }
declare global {
  interface Window { joyjoyTable?: TableWindow }
}
