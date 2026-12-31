# JoyJoy

Juega con tus amigos como si estuvieran sentados a tu lado. Cada persona instala la misma app en su PC (Linux o Windows) y cualquiera puede compartir su pantalla o conectarse a la de otro. Cada amigo recibe su propio mando virtual en el PC que comparte.

El video va directo de un PC al otro. El servidor solo maneja cuentas, amigos e invitaciones, y retransmite únicamente cuando los routers no permiten la conexión directa.

## Descargar

| Tu PC | Archivo |
|---|---|
| Windows 10 u 11 | **[Instalador](https://github.com/gustavoriveracataldo/JoyJoy/releases/latest/download/JoyJoy-Windows-Instalador.exe)** |
| Windows, sin instalar nada | [Portátil](https://github.com/gustavoriveracataldo/JoyJoy/releases/latest/download/JoyJoy-Windows-Portable.exe) |
| Linux | [AppImage](https://github.com/gustavoriveracataldo/JoyJoy/releases/latest/download/JoyJoy-Linux.AppImage) |

1. Abre el archivo. En Windows puede aparecer «Windows protegió su PC», porque la app no está firmada: presiona **Más información** y **Ejecutar de todas formas**. En Linux, dale antes permiso de ejecución.
2. Crea tu cuenta y agrega a tus amigos por su nombre de usuario.
3. JoyJoy comparte tu pantalla al abrirse, pero nadie entra sin que lo aceptes. Si no quieres compartir, apágalo en **Ajustes › Este PC**.

Para que otros usen mandos en tu PC con Windows, instala también [ViGEmBus](https://github.com/nefarius/ViGEmBus/releases). Para jugar en el PC de otro no hace falta.

En Linux, si JoyJoy avisa que tus amigos no podrán usar mandos, presiona **Activar mandos**: el sistema te pide la contraseña una sola vez.

## Desarrollo: probarlo en este PC

```bash
just setup     # solo la primera vez
just build
just server    # déjalo abierto en una terminal
just app http://localhost:8787   # en otra terminal
```

Crea una cuenta y elige qué pantalla mostrar. Tus datos locales quedan en `~/.cache/joyjoy/data`.

Desde entonces, JoyJoy comparte apenas se abre y recuerda la pantalla elegida, para que puedas entrar a tu PC desde otro lado. Tus amigos igual necesitan que los aceptes. Se apaga en **Ajustes › Este PC**, donde también puedes hacer que se abra al encender el PC. Al cerrar la ventana sigue compartiendo; para cerrarlo del todo, usa **Salir** en su icono de la bandeja.

## Jugar con amigos por internet

Todos usan el mismo servidor. Solo presenta a los PC entre sí: el video va directo de uno a otro.

### En Cloudflare, gratis (recomendado)

```bash
just cloudflare
```

El asistente publica el servidor en tu cuenta de Cloudflare, en una dirección fija que no depende de que tu PC esté encendido. La app que compiles después ya la trae: tus amigos la abren, crean su cuenta y listo. El mismo comando sirve para actualizarlo y para cerrar el registro cuando ya estén todos.

- **Costo:** nada. El plan gratuito alcanza para tenerlo conectado todo el día, porque el video no pasa por ahí. Si se pasara del límite, deja de responder hasta las 00:00 UTC en vez de cobrar.
- **Si dos PC no logran conectarse:** algunos routers no permiten el camino directo y hace falta un repetidor. Viene apagado. Para activarlo, crea una llave TURN en [Cloudflare › Realtime](https://dash.cloudflare.com/?to=/:account/realtime/turn) y guárdala en el servidor como los secretos `TURN_KEY_ID` y `TURN_KEY_TOKEN`. Los primeros 1.000 GB de cada mes son gratis y después cuesta 0,05 dólares por GB; una hora a 20 Mbps son unos 9 GB por persona.

### Una prueba rápida

Con `just server` abierto, ejecuta `just tunnel`. Mostrará una dirección `https://….trycloudflare.com` que cambia cada vez; escríbela en la app de cada uno o envía un enlace de invitación. No incluye repetidor, así que con algunos routers no conectará.

### En un servidor propio

Necesita IP pública y un dominio.

```bash
cd deploy
cp .env.example .env    # completa el dominio, la IP y la clave
podman compose up -d    # o docker compose
```

Abre los puertos 80/tcp, 443/tcp, 3478/tcp+udp y 49160-49400/udp.

## Instaladores

Al subir una etiqueta `v*`, el flujo **Instaladores** de GitHub Actions compila todo, prueba la app en un Windows real y publica los archivos de la sección Descargar. En tu PC, `just package` crea en `release/` el AppImage y un zip para Windows.

## Qué puede hacer cada sistema

| | Linux | Windows |
|---|---|---|
| Conectarse a un amigo | Sí | Sí |
| Compartir pantalla y sonido | Sí | Sí |
| Silenciar apps para tus amigos | Sí, con el motor propio | Sí, desde Windows 10 versión 2004 |
| Recibir teclado y mouse | Sí | Sí |
| Recibir mandos | Sí | Sí, con [ViGEmBus](https://github.com/nefarius/ViGEmBus/releases) |
| Cambiar de puesto con un amigo | Sí, con mandos de Xbox y compatibles | Solo tus amigos entre ellos |
| Codificación por hardware | NVIDIA (NVENC), AMD e Intel (VAAPI o Vulkan) | La que ofrezca Chromium |

Quien solo quiere jugar también puede entrar desde el navegador con un enlace, sin instalar nada.

En Linux, el motor con NVENC necesita librerías compatibles con Fedora 45 o Bazzite 45. En otras distribuciones la app usa la captura de Chromium.

## Cambiar de puesto

Es como pasarse los controles en persona. Alguien mantiene medio segundo la combinación en su mando (los dos botones superiores y el central izquierdo: **LB + RB + View** en Xbox, **L + R + −** en Nintendo) y una pantalla tapa el juego en todos los PC. Cada mando aparece con el nombre de su dueño, se mueve entre P1, P2 y los demás puestos, y confirma con el botón de abajo. El puesto toma color cuando alguien lo elige. Al confirmar todos, cada uno controla su nuevo puesto. El juego no nota nada: ningún mando se desconecta.

**Dos en el mismo puesto.** Si dos confirman el mismo, lo manejan entre los dos: el juego recibe los botones de ambos como si fueran un solo mando. Sirve para repartirse los personajes de un equipo en juegos como *Marvel vs. Capcom 3* o *Dragon Ball FighterZ*. El puesto que sobra queda conectado y quieto, y para separarse cada uno elige el suyo de nuevo.

**Un puesto que nadie usa.** También se puede elegir, incluso sin nadie conectado: sirve para probar un juego como P1 y después como P2. El que dejas queda conectado y quieto. Si alguien se va, su puesto queda libre para que otro lo tome.

La combinación se elige en **Ajustes › Mandos**, tocando los botones del dibujo o con **Elegir con el mando**. También se abre con **Cambiar puestos**, en tu PC o en el menú de quien está conectado.

En Linux tu propio mando también participa. Para eso, mientras compartes entra al juego a través de un mando virtual:

- Abre JoyJoy **antes** que el juego.
- El mando original queda visible, pero quieto. Si un juego asigna los jugadores por orden y te toma como jugador 2, apaga «Mi mando también cambia de puesto».
- Los mandos de PlayStation, Nintendo y Steam no participan, porque los juegos los leen directamente. Los de tus amigos sirven todos.

## Mientras juegas en el PC de otro

El ícono casi transparente de la esquina abre el menú: volumen, pantalla completa, puestos y salir. Se puede arrastrar a donde no moleste. Si estás controlando el mouse, **Ctrl + Alt + J** lo suelta y abre el menú.

## Rendimiento y formato de video

**Ajustes › Video › Medir mi internet** calcula cuánto puede enviar tu PC y recomienda resolución, fluidez, velocidad y formato según cuántos amigos jueguen a la vez. Deja un margen para que tu propio juego no se atrase. Durante unos siete segundos envía datos de relleno a [speed.cloudflare.com](https://speed.cloudflare.com), que ve tu dirección IP y la de tu servidor de JoyJoy, nada más. Mide sin nadie conectado, porque el video ocupa parte de la subida.

En **Ajustes › Video** puedes elegir H.265 o AV1, que se ven más nítidos a la misma velocidad. Solo aparecen los que codifica tu tarjeta de video; por ejemplo, las NVIDIA de la serie 30 manejan H.265 pero no AV1. A quien no pueda recibir el formato elegido le llega H.264, y si a alguien no le aparece la imagen, su app se pasa sola a H.264. La app de Linux todavía no recibe H.265.

## Silenciar apps

En **Ajustes › Sonido** de tu PC se ven las apps con sonido. Apaga las que no quieras transmitir: tú las sigues oyendo y tus amigos no. Sirve sobre todo para Discord, cuando ya están en la misma llamada. Se puede cambiar mientras juegan y queda guardado en ese PC.

- El sonido se separa por programa. Si usas Discord en el navegador, tendrás que silenciar el navegador completo.
- En Windows, mientras haya alguna app silenciada, tus amigos tampoco oyen los avisos del sistema.

## Seguridad

- Nadie entra sin que lo aceptes, salvo a quien marques con «Dejarle entrar siempre».
- Quien quiere entrar aparece en **Amigos**, y solo lo aceptas o lo rechazas. Lo que puede usar se decide antes, con el icono de ajustes al lado de su nombre: sonido, mando, teclado y mouse. Al principio son sonido y mando, igual que para quien llega con un enlace. Los iconos que aparecen junto a quien está conectado valen solo para esa sesión: tachado es bloqueado.
- El dibujo del mando, teclado o mouse se pone verde mientras esa persona lo está usando y llega a tu PC. Si presiona y no cambia de color, sus botones no están llegando.
- **Sacar** desconecta a alguien al instante y le quita la entrada automática.
- Los permisos se aplican en el PC que comparte. Dar teclado y mouse equivale a sentar a esa persona frente a tu PC.
- Video, sonido y controles viajan cifrados de extremo a extremo entre los dos PC. Aun así, quien administra el servidor podría aprobar conexiones en tu nombre: usa uno tuyo o de alguien de confianza.

## Cómo está organizado

| Carpeta | Contenido |
|---|---|
| `native/` | Rust. `joyjoy-host`: motor de Linux (portal de Wayland, PipeWire, codificación por hardware, WebRTC). `joyjoy-input`: mandos, teclado y mouse, y en Windows el sonido por app |
| `server/` | TypeScript y SQLite. `node.ts` lo ejecuta en un PC y `worker.ts` en Cloudflare |
| `web/` | Interfaz en React. `lib/webhost.ts` comparte pantalla en Windows |
| `app/` | App de escritorio (Electron) |
| `deploy/` | Servidor propio completo, con HTTPS y repetidor TURN |
| `e2e/` | Pruebas de punta a punta |

`just test` ejecuta todas las pruebas. Las de punta a punta crean mandos virtuales reales por unos segundos.

## Pendiente

- Probar en equipos de verdad: tarjetas AMD e Intel en Linux, H.265 hacia Windows, y teclado y mouse en Windows.
- Que en Windows el mando de quien comparte también cambie de puesto. Requiere el driver HidHide.
- El mouse remoto funciona en modo relativo, como en un juego.
