import type { ButtonHTMLAttributes, ReactNode } from 'react'

const icon = (path: ReactNode, wide = 24) => <svg viewBox={`0 0 ${wide} 24`} width={(wide * 22) / 24} height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{path}</svg>
const screen = <rect x="2.500" y="4" width="19" height="13" rx="2.500" />
const pad = <><path d="M7.500 7h9a5 5 0 0 1 4.900 4l.8 4.200a2.300 2.300 0 0 1-4 2L16 15H8l-2.200 2.200a2.300 2.300 0 0 1-4-2L2.600 11a5 5 0 0 1 4.900-4z" /><path d="M8 9.500v3M6.500 11h3M15.500 11h.01M17.500 11h.01" /></>
const person = <><circle cx="10" cy="8" r="3.500" /><path d="M3.500 19.500a6.500 6.500 0 0 1 13 0" /></>

export const ICONS = {
  audio: icon(<><path d="M4 9.500v5h3.500L12 18.500v-13L7.500 9.500z" /><path d="M15.500 9a4.200 4.200 0 0 1 0 6M18 6.500a8 8 0 0 1 0 11" /></>),
  gamepad: icon(pad),
  invite: icon(<>{pad}<path d="M28 4.500v6M25 7.500h6" /></>, 32),
  keyboard: icon(<><rect x="2.500" y="6" width="19" height="12" rx="2.500" /><path d="M6.500 10h.01M10 10h.01M14 10h.01M17.500 10h.01M8 14h8" /></>),
  mouse: icon(<><rect x="6.500" y="3" width="11" height="18" rx="5.500" /><path d="M12 7v3.500" /></>),
  share: icon(<>{screen}<path d="M8 21h8M12 13.500v-6M9.500 9.500 12 7l2.500 2.500" /></>),
  stop: icon(<>{screen}<path d="M8 21h8M9.800 8.300l4.400 4.400M14.200 8.300l-4.400 4.400" /></>),
  screens: icon(<><rect x="2.500" y="8" width="14" height="10" rx="2" /><path d="M7.500 4.500h12a2 2 0 0 1 2 2V14" /></>),
  link: icon(<path d="M10 14.200a4 4 0 0 0 5.700 0l3.200-3.200a4 4 0 0 0-5.700-5.700l-1.300 1.300M14 9.800a4 4 0 0 0-5.700 0L5.100 13a4 4 0 0 0 5.700 5.700l1.300-1.300" />),
  swap: icon(<path d="M4 8.500h15.500L16 5M20 15.500H4.500L8 19" />),
  settings: icon(<><path d="M3.500 7.500h9M18 7.500h2.500M3.500 16.500H6M11.500 16.500h9" /><circle cx="15.200" cy="7.500" r="2.700" /><circle cx="8.800" cy="16.500" r="2.700" /></>),
  play: icon(<path d="M8 5.200v13.600L18.800 12z" fill="currentColor" />),
  check: icon(<path d="m4.500 12.500 5 5L19.500 7" />),
  close: icon(<path d="m6 6 12 12M18 6 6 18" />),
  add: icon(<>{person}<path d="M19 7v6M16 10h6" /></>),
  kick: icon(<>{person}<path d="m17 8 4.500 4.500M21.500 8 17 12.500" /></>),
  leave: icon(<path d="M10 4.500H6.500a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2H10M15.500 8l4 4-4 4M19 12H9.500" />),
  info: icon(<><circle cx="12" cy="12" r="8.500" /><path d="M12 11.500V16M12 8h.01" /></>),
  open: icon(<path d="M13 3 5.500 13.500h5.800L10.500 21l8-11h-6z" />),
}

/** Botón que solo muestra su dibujo: el nombre aparece al pasar el mouse y lo leen los lectores de pantalla. */
export const IconButton = ({ icon, name, className = '', ...rest }: { icon: keyof typeof ICONS; name: string } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'name'>) => (
  <button type="button" className={`icon ${className}`} aria-label={name} title={name} {...rest}>{ICONS[icon]}</button>
)
