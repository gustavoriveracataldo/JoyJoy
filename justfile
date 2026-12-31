# JoyJoy: todo se compila dentro de contenedores; no hace falta instalar Rust ni Node.
cache := env("JOYJOY_CACHE", env("HOME") / ".cache/joyjoy")
box := "podman run --rm --init --security-opt label=disable -v " + quote(justfile_directory()) + ":/src -v " + cache + "/cargo:/cargo -v " + cache + "/target:/target -v " + cache + "/npm:/npm -v " + cache + "/server_modules:/src/server/node_modules -v " + cache + "/web_modules:/src/web/node_modules -v " + cache + "/app_modules:/src/app/node_modules -v " + cache + "/e2e_modules:/src/e2e/node_modules -e CARGO_HOME=/cargo -e CARGO_TARGET_DIR=/target -e npm_config_cache=/npm -e electron_config_cache=/npm/electron -e ELECTRON_BUILDER_CACHE=/npm/eb"

_default:
    @just --list

# Primera vez: prepara los contenedores y descarga las dependencias
setup:
    mkdir -p {{cache}}/{cargo,target,npm,server_modules,web_modules,app_modules,e2e_modules,release,data}
    podman build -t joyjoy-dev -f dev/Containerfile dev
    podman build -t joyjoy-e2e -f dev/Containerfile.e2e dev
    for d in server web app e2e; do {{box}} -w /src/$d joyjoy-dev npm ci --no-audit --no-fund; done
    {{box}} -w /src/app joyjoy-dev node node_modules/electron/install.js

# Compila todo
build: _web _native

_web:
    {{box}} -w /src/web joyjoy-dev npm run build

_native:
    {{box}} -w /src/native joyjoy-dev cargo build --release --bins --examples
    {{box}} -w /src/native -e RUSTFLAGS="-C target-feature=+crt-static" joyjoy-dev cargo build --release --no-default-features --bin joyjoy-input --target x86_64-unknown-linux-gnu --target-dir /target/static
    {{box}} -w /src/native joyjoy-dev cargo build --release --no-default-features --bin joyjoy-input --target x86_64-pc-windows-gnu --target-dir /target/win
    mkdir -p app/bin/linux app/bin/win
    cp {{cache}}/target/release/joyjoy-host {{cache}}/target/static/x86_64-unknown-linux-gnu/release/joyjoy-input app/bin/linux/
    cp {{cache}}/target/win/x86_64-pc-windows-gnu/release/joyjoy-input.exe app/bin/win/

# Servidor local en http://localhost:8787
server:
    mkdir -p {{cache}}/data
    {{box}} -it --name joyjoy-server --network host -v {{cache}}/data:/data -e DATA_DIR=/data -e TRUST_PROXY=1 -w /src/server joyjoy-dev npm start

# Publica o actualiza el servidor en Cloudflare, paso a paso (gratis)
cloudflare: _web
    mkdir -p {{cache}}/wrangler
    {{box}} -it --network host -v {{cache}}/wrangler:/wrangler -e XDG_CONFIG_HOME=/wrangler -w /src/server joyjoy-dev node cloudflare.ts

# Abre la app desde el código fuente. Sin dirección usa la guardada, o la de `just cloudflare`
app server="":
    JOYJOY_SERVER={{server}} {{cache}}/app_modules/electron/dist/electron app

# Da al servidor local una dirección pública temporal, para probar con amigos sin contratar nada
tunnel:
    podman run --rm -it --network host docker.io/cloudflare/cloudflared tunnel --url http://localhost:8787

# Todas las pruebas
test:
    {{box}} -w /src/server joyjoy-dev npm run check
    {{box}} -w /src/server joyjoy-dev npm test
    {{box}} -w /src/server joyjoy-dev npm run test:cloudflare
    {{box}} -w /src/web joyjoy-dev npm test
    {{box}} -w /src/native joyjoy-dev cargo test --release --lib
    e2e/run.sh
    UINPUT=/dev/uinput-real e2e/run.sh pads.test.ts

# Crea la app para Linux (AppImage) y Windows (zip) en release/
package: build
    {{box}} -v {{cache}}/release:/out -w /src/app joyjoy-dev npx electron-builder --linux AppImage --win zip --x64 -c.directories.output=/out --publish never
    mkdir -p release
    cp {{cache}}/release/JoyJoy-Linux.AppImage {{cache}}/release/JoyJoy-win.zip release/
