/** Contesta los pings del servidor y corta la conexión si deja de oírse, para que se abra otra. */
export function keepAlive(ws: WebSocket) {
  let timer = 0
  const heard = () => {
    clearTimeout(timer)
    timer = window.setTimeout(() => ws.close(), 70_000)
  }
  ws.addEventListener('open', heard)
  ws.addEventListener('close', () => clearTimeout(timer))
  ws.addEventListener('message', (e) => {
    heard()
    if (e.data === '{"t":"ping"}') ws.send('{"t":"pong"}')
  })
}
