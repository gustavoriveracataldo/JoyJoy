// Dos PC con la app instalada, cada uno con su cuenta: se conectan en ambos sentidos.
// En Linux, uno comparte con el motor propio y el otro con la captura de Chromium, que es la de Windows.
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { Page } from 'playwright-core'
import { Lab, login, waitVideo, WINDOWS } from './lib.ts'

const lab = new Lab()
after(() => lab.close())

async function connect(from: Page, to: Page, name: string) {
  await to.getByRole('button', { name: 'Compartir pantalla' }).click()
  await from.getByRole('button', { name: 'Conectar', exact: true }).click()
  await to.getByText(`${name} quiere entrar`).waitFor()
  await to.getByRole('button', { name: /^Solo mirar/ }).click()
  await waitVideo(from)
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

  await connect(friend, me, 'amigo-test')
  if (process.env.SHOTS) await me.screenshot({ path: join(process.env.SHOTS, 'app.png') })
  await connect(me, friend, 'yo-test')
})
