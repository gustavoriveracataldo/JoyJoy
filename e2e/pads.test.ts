// Un Linux que no deja crear mandos virtuales: el botón del aviso lo resuelve sin que el amigo ya conectado haga nada.
// La contraseña se simula, pero el cambio en el sistema es el código real de la app.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { connect, Lab, letIn, login, PAD, waitVideo, Watch } from './lib.ts'

const lab = new Lab()
after(() => lab.close())
const real = process.env.UINPUT

for (const engine of ['native', 'web'] as const) {
  test(`activar mandos con el motor ${engine}`, { skip: !real && 'requiere UINPUT=/dev/uinput-real', timeout: 60_000 }, async () => {
    const tools = join(lab.dir, 'tools')
    const refuse = join(lab.dir, 'refuse')
    mkdirSync(tools, { recursive: true })
    const tool = (name: string, body: string) => {
      writeFileSync(join(tools, name), `#!/bin/sh\n${body}\n`)
      chmodSync(join(tools, name), 0o755)
    }
    tool('pkexec', `[ -e '${refuse}' ] && exit 126\nexec "$@"`)
    tool('modprobe', `ln -sf '${real}' /dev/uinput`)
    tool('udevadm', 'exit 0')
    if (!process.env.PATH!.startsWith(tools)) process.env.PATH = `${tools}:${process.env.PATH}`
    rmSync('/dev/uinput', { force: true })
    writeFileSync(refuse, '')

    if (!lab.url) await lab.server()
    const [owner, friend] = [`dueno-${engine}`, `amigo-${engine}`]
    const a = await lab.api('POST', 'register', { username: owner, name: owner, password: 'contraseña-larga' })
    const b = await lab.api('POST', 'register', { username: friend, name: friend, password: 'contraseña-larga' })
    await lab.api('POST', 'friends', { username: friend }, a.cookie)
    await lab.api('POST', 'friends', { username: owner }, b.cookie)

    const me = await lab.app(owner, engine)
    await login(me, lab.url, owner)
    const warning = me.getByText('Tus amigos no podrán usar mandos en este PC.')
    await warning.waitFor()
    await me.getByRole('button', { name: 'Compartir pantalla' }).click()
    const guest = await lab.page(friend)
    await login(guest, lab.url, friend)
    await connect(guest)
    await letIn(me, friend)
    await waitVideo(guest)
    await guest.evaluate(() => (window as any).__plug(0))
    await guest.getByText('Falta un permiso del sistema').first().waitFor()

    // Si cierra la ventana de la contraseña, se le explica y puede volver a intentarlo.
    const button = me.getByRole('button', { name: 'Activar mandos' })
    if (process.env.SHOTS) await me.screenshot({ path: join(process.env.SHOTS, `mandos-${engine}.png`) })
    await button.click()
    await me.getByText('No se autorizó el cambio.').waitFor()
    assert.ok(!existsSync('/dev/uinput'))

    rmSync(refuse)
    const pad = new Watch(lab, `${PAD} 2`)
    await button.click()
    await warning.waitFor({ state: 'detached' })
    assert.match(readFileSync('/etc/udev/rules.d/70-joyjoy.rules', 'utf8'), /^KERNEL=="uinput".*TAG\+="uaccess"/)
    // El mando que ya tenía enchufado empieza a funcionar solo.
    await pad.see('ready 045e:028e')
    await guest.evaluate(() => (window as any).__press(0, 3, 1))
    await pad.see('1 308 1')
    await me.close()
  })
}
