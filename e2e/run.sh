#!/usr/bin/env bash
# Pruebas de punta a punta dentro de un contenedor con pantalla virtual. Uso: e2e/run.sh [archivo.test.ts ...]
# UINPUT=/dev/otro simula un PC sin permiso para crear mandos: el dispositivo verdadero queda en otra ruta.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cache=${JOYJOY_CACHE:-$HOME/.cache/joyjoy}
exec podman run --rm --init --shm-size 1g --security-opt label=disable --device "/dev/uinput:${UINPUT:-/dev/uinput}" -e UINPUT -v /dev/input:/dev/input \
  -v "$root":/src -v "$cache/target":/target:ro -v "$cache/server_modules":/src/server/node_modules \
  -v "$cache/app_modules":/src/app/node_modules -v "$cache/e2e_modules":/src/e2e/node_modules \
  -w /src/e2e joyjoy-e2e xvfb-run -a -s "-screen 0 1360x860x24" node --test --test-concurrency=1 "${@:-*.test.ts}"
