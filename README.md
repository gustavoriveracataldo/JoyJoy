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
2. Escribe la dirección del servidor que te pasó tu amigo.
3. Crea tu cuenta y agrégalo por su nombre de usuario.

Para que otros usen mandos en tu PC con Windows, instala también [ViGEmBus](https://github.com/nefarius/ViGEmBus/releases). Para jugar en el PC de otro no hace falta.

## Desarrollo: probarlo en este PC

```bash
just setup     # solo la primera vez
just build
just server    # déjalo abierto en una terminal
just app       # en otra terminal
```

Crea una cuenta, presiona **Compartir pantalla** y elige qué mostrar. Tus datos locales quedan en `~/.cache/joyjoy/data`.

## Jugar con amigos por internet

Todos deben usar el mismo servidor, y este necesita una dirección `https://`.

**Para una prueba rápida:** con `just server` abierto, ejecuta `just tunnel`. Mostrará una dirección `https://….trycloudflare.com`. Escríbela en la app de cada uno, incluida la tuya, o envía un enlace de invitación. La dirección cambia cada vez y no incluye retransmisión, así que con algunos routers no conectará.

**Para usarlo siempre:** un servidor pequeño con IP pública y un dominio.

```bash
cd deploy
cp .env.example .env    # completa el dominio, la IP y las claves
podman compose up -d    # o docker compose
```

Abre los puertos 80/tcp, 443/tcp, 3478/tcp+udp y 49160-49400/udp. Cuando la conexión se retransmite, una hora a 20 Mbps consume unos 9 GB de entrada y 9 GB de salida del servidor.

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

La combinación se elige en **Ajustes › Mandos**, tocando los botones del dibujo o con **Elegir con el mando**. También se abre con **Cambiar puestos**, en tu PC o en el menú de quien está conectado.

En Linux tu propio mando también participa. Para eso, mientras compartes entra al juego a través de un mando virtual:

- Comparte **antes** de abrir el juego.
- El mando original queda visible, pero quieto. Si un juego asigna los jugadores por orden y te toma como jugador 2, apaga «Mi mando también cambia de puesto».
- Los mandos de PlayStation, Nintendo y Steam no participan, porque los juegos los leen directamente. Los de tus amigos sirven todos.

## Mientras juegas en el PC de otro

El ícono casi transparente de la esquina abre el menú: volumen, pantalla completa, puestos y salir. Se puede arrastrar a donde no moleste. Si estás controlando el mouse, **Ctrl + Alt + J** lo suelta y abre el menú.

## Formato de video

En **Ajustes › Video** puedes elegir H.265 o AV1, que se ven más nítidos a la misma velocidad. Solo aparecen los que codifica tu tarjeta de video; por ejemplo, las NVIDIA de la serie 30 manejan H.265 pero no AV1. A quien no pueda recibir el formato elegido le llega H.264, y si a alguien no le aparece la imagen, su app se pasa sola a H.264. La app de Linux todavía no recibe H.265.

## Silenciar apps

En **Ajustes › Sonido** de tu PC se ven las apps con sonido. Apaga las que no quieras transmitir: tú las sigues oyendo y tus amigos no. Sirve sobre todo para Discord, cuando ya están en la misma llamada. Se puede cambiar mientras juegan y queda guardado en ese PC.

- El sonido se separa por programa. Si usas Discord en el navegador, tendrás que silenciar el navegador completo.
- En Windows, mientras haya alguna app silenciada, tus amigos tampoco oyen los avisos del sistema.

## Seguridad

- Nadie entra sin que lo aceptes, salvo a quien marques con «Dejarle entrar siempre».
- Con **Acceso**, en la lista de amigos, eliges de antemano si cada uno puede usar sonido, mando, teclado y mouse. Los interruptores que aparecen junto a quien está conectado valen solo para esa sesión.
- **Sacar** desconecta a alguien al instante y le quita la entrada automática.
- Los permisos se aplican en el PC que comparte. Dar teclado y mouse equivale a sentar a esa persona frente a tu PC.
- Video, sonido y controles viajan cifrados de extremo a extremo entre los dos PC. Aun así, quien administra el servidor podría aprobar conexiones en tu nombre: usa uno tuyo o de alguien de confianza.

## Cómo está organizado

| Carpeta | Contenido |
|---|---|
| `native/` | Rust. `joyjoy-host`: motor de Linux (portal de Wayland, PipeWire, codificación por hardware, WebRTC). `joyjoy-input`: mandos, teclado y mouse, y en Windows el sonido por app |
| `server/` | Node + TypeScript. Usa PostgreSQL, o PGlite si no se define `DATABASE_URL` |
| `web/` | Interfaz en React. `lib/webhost.ts` comparte pantalla en Windows |
| `app/` | App de escritorio (Electron) |
| `deploy/` | Servidor completo con HTTPS, PostgreSQL y TURN |
| `e2e/` | Pruebas de punta a punta |

`just test` ejecuta todas las pruebas. Las de punta a punta crean mandos virtuales reales por unos segundos.

## Pendiente

- Probar en equipos de verdad: tarjetas AMD e Intel en Linux, H.265 hacia Windows, y teclado y mouse en Windows.
- Que en Windows el mando de quien comparte también cambie de puesto. Requiere el driver HidHide.
- El mouse remoto funciona en modo relativo, como en un juego.
