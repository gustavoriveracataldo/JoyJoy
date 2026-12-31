// Permiso para crear mandos virtuales en Linux. Muchas distribuciones no lo dan: se agrega una regla del sistema, una sola vez.
import { execFile } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

/** Solo para quien tiene la sesión abierta en este PC (`uaccess`): la misma regla que trae Steam. Rige al instante y tras reiniciar. */
const SCRIPT = `set -e
mkdir -p /etc/udev/rules.d /etc/modules-load.d
echo 'KERNEL=="uinput", SUBSYSTEM=="misc", TAG+="uaccess", OPTIONS+="static_node=uinput"' > /etc/udev/rules.d/70-joyjoy.rules
echo uinput > /etc/modules-load.d/joyjoy.conf
modprobe uinput
udevadm control --reload
udevadm trigger --action=change --name-match=/dev/uinput --settle`

const allowed = () => {
  try {
    accessSync('/dev/uinput', constants.W_OK)
    return true
  } catch {
    return false
  }
}

/** El sistema pide la contraseña en su propia ventana; JoyJoy nunca la ve. Devuelve el problema, o vacío si quedó listo. */
export async function allowPads() {
  if (allowed()) return ''
  const [code, detail] = await new Promise((done) => execFile('pkexec', ['/bin/sh', '-c', SCRIPT], (e, _out, err) => done([e ? e.code : 0, err.trim()])))
  if (code === 126) return 'No se autorizó el cambio.'
  if (code === 'ENOENT' || code === 127) return 'No se obtuvo el permiso de administrador.'
  if (code !== 0) return `No se pudo activar: ${detail.split('\n').pop() || `error ${code}`}`
  for (let i = 0; i < 20; i++) {
    if (allowed()) return ''
    await sleep(100)
  }
  return 'El permiso quedó listo, pero falta reiniciar este PC para que rija.'
}
