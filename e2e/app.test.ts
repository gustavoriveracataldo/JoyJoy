// Dos PC con la app instalada, cada uno con su cuenta: se conectan en ambos sentidos.
// En Linux, uno comparte con el motor propio y el otro con la captura de Chromium, que es la de Windows.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { Page } from 'playwright-core'
import { connect, Lab, letIn, login, waitVideo, WINDOWS } from './lib.ts'

const lab = new Lab()
after(() => lab.close())

async function visit(from: Page, to: Page, name: string) {
  await to.getByRole('button', { name: 'Compartir pantalla' }).click()
  await connect(from)
  await letIn(to, name)
  await waitVideo(from)
  // Por omisión puede jugar; al tachar el mando, solo mira.
  await to.getByRole('group', { name: `Permisos de ${name}` }).getByRole('switch', { name: 'Mando', checked: true }).click()
  await from.getByText('Solo estás mirando').waitFor({ state: 'attached' })
  await from.getByRole('button', { name: 'Menú de JoyJoy' }).click()
  await from.getByRole('button', { name: 'Salir' }).click()
  await to.getByRole('button', { name: 'Dejar de compartir' }).click()
}

test('dos apps: yo al PC de mi amigo y mi amigo al mío', { timeout: 90_000 }, async () => {
  await lab.server()
  for (const username of ['yo', 'amigo'].map((n) => `${n}-test`)) await lab.api('POST', 'register', { username, name: username, password: 'contraseña-larga' })
  const [me, friend] = await Promise.all([lab.app('uno', WINDOWS ? 'web' : 'native'), lab.app('dos', 'web')])
  await Promise.all([login(me, lab.url, 'yo-test'), login(friend, lab.url, 'amigo-test')])
  for (const p of [me, friend]) await p.getByText('Este PC', { exact: true }).waitFor()

  await me.getByLabel('Usuario de tu amigo').fill('amigo-test')
  await me.getByRole('button', { name: 'Agregar' }).click()
  await friend.getByRole('button', { name: 'Aceptar' }).click()

  await visit(friend, me, 'amigo-test')
  if (process.env.SHOTS) await me.screenshot({ path: join(process.env.SHOTS, 'app.png') })
  await visit(me, friend, 'yo-test')
})

test('al abrir la app ya se está compartiendo, salvo que se apague en los ajustes', { timeout: 60_000 }, async () => {
  if (!lab.url) await lab.server()
  await lab.api('POST', 'register', { username: 'remoto', name: 'Remoto', password: 'contraseña-larga' })
  const me = await lab.app('tres', WINDOWS ? 'web' : 'native', 'source', true)
  await login(me, lab.url, 'remoto')
  const stop = me.getByRole('button', { name: 'Dejar de compartir' })
  await stop.waitFor()
  // Si se deja de compartir, no insiste.
  await stop.click()
  const start = me.getByRole('button', { name: 'Compartir pantalla' })
  await start.waitFor()
  await me.waitForTimeout(700)
  assert.ok(await start.isVisible())
  await me.reload()
  await stop.waitFor()
  await me.getByRole('button', { name: 'Ajustes' }).click()
  await me.getByRole('tab', { name: 'Este PC' }).click()
  await me.getByLabel('Compartir al abrir JoyJoy').uncheck()
  await me.getByRole('button', { name: 'Guardar' }).click()
  await me.getByRole('dialog').waitFor({ state: 'detached' })
  await me.reload()
  await start.waitFor()
  await me.waitForTimeout(700)
  assert.ok(await start.isVisible())
})
