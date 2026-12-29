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
| Codificación por hardware | NVIDIA (NVENC) | La que ofrezca Chromium |

Quien solo quiere jugar también puede entrar desde el navegador con un enlace, sin instalar nada.

En Linux, el motor con NVENC necesita librerías compatibles con Fedora 45 o Bazzite 45. En otras distribuciones la app usa la captura de Chromium.

## Silenciar apps

En **Ajustes** de tu PC, la sección «Qué apps oyen tus amigos» muestra las apps con sonido. Apaga las que no quieras transmitir: tú las sigues oyendo y tus amigos no. Sirve sobre todo para Discord, cuando ya están en la misma llamada. Se puede cambiar mientras juegan y queda guardado en ese PC.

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
| `native/` | Rust. `joyjoy-host`: motor de Linux (portal de Wayland, PipeWire, NVENC, WebRTC). `joyjoy-input`: mandos, teclado y mouse, y en Windows el sonido por app |
| `server/` | Node + TypeScript. Usa PostgreSQL, o PGlite si no se define `DATABASE_URL` |
| `web/` | Interfaz en React. `lib/webhost.ts` comparte pantalla en Windows |
| `app/` | App de escritorio (Electron) |
| `deploy/` | Servidor completo con HTTPS, PostgreSQL y TURN |
| `e2e/` | Pruebas de punta a punta |

`just test` ejecuta todas las pruebas. Las de punta a punta crean mandos virtuales reales por unos segundos.

## Pendiente

- Probar con mandos, teclado y mouse en un PC con Windows de verdad.
- H.265 y AV1. Hoy todo va en H.264.
- NVENC es la única codificación por hardware del motor de Linux; con AMD o Intel codifica el procesador.
- El mouse remoto funciona en modo relativo, como en un juego.
