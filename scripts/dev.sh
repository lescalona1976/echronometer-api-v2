#!/bin/bash
# Levanta todo para trabajar en local con un solo comando, igual que api_eauction_v2/scripts/dev.sh: el Node del proyecto,
# el túnel a `echronometer_test` y la API en modo desarrollo (se recarga sola al cambiar el código). El túnel se reabre
# solo si la red lo corta. Ctrl+C apaga todo.
# Uso: scripts/dev.sh          (solo esta Mac: Postman)
#      scripts/dev.sh --lan    (también el teléfono en la misma wifi: escucha en 0.0.0.0 y muestra la orden de flutter run)
set -euo pipefail
cd "$(dirname "$0")/.."

# El Node del proyecto, sin tocar el global (el mismo de scripts/env.sh).
export PATH="$HOME/Development/node/node-v24.22.2-darwin-arm64/bin:$PATH"
echo "Node $(node -v)"

LAN=0
[ "${1:-}" = "--lan" ] && LAN=1

PORT_DB=33306
PORT_API=$(grep -E '^PORT=' .env | cut -d= -f2-)
PORT_API=${PORT_API:-4400}
HOST=$(grep -E '^DROPLET_HOST=' .env | cut -d= -f2-)
[ -n "$HOST" ] || { echo "Falta DROPLET_HOST en .env"; exit 1; }

tunnel_open() { lsof -nP -iTCP:$PORT_DB -sTCP:LISTEN >/dev/null 2>&1; }

# Un túnel ajeno (de otra terminal, o el de eAuction, que usa el mismo puerto) puede cerrarse en cualquier momento y
# dejar a la API sin base: este script usa siempre el suyo.
if tunnel_open; then
  echo "El puerto $PORT_DB ya está ocupado por otro túnel (puede ser el de eAuction). Ciérralo y vuelve a correr este script."
  lsof -nP -iTCP:$PORT_DB -sTCP:LISTEN | tail -n +2 | awk '{print "  proceso", $2, $1}' | sort -u
  exit 1
fi

# La API tampoco puede arrancar si otra ya ocupa su puerto.
if lsof -nP -iTCP:"$PORT_API" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "El puerto $PORT_API ya está ocupado (¿otra API corriendo?). Ciérrala y vuelve a correr este script."
  exit 1
fi

# El túnel se reabre solo si la red lo corta (por ejemplo, «Broken pipe» al cambiar de wifi o al dormir la Mac).
# `ControlPath=none`: conexión propia. `ServerAliveCountMax=3`: detecta el corte en unos 90 s.
# La limpieza se arma antes de abrir el túnel: un fallo temprano tampoco deja un ssh vivo.
TUNNEL_LOOP=""
cleanup() {
  [ -n "$TUNNEL_LOOP" ] && kill "$TUNNEL_LOOP" 2>/dev/null || true
  pkill -f "ssh .*-L $PORT_DB:127.0.0.1:3306" 2>/dev/null || true
  echo "Túnel a la base: cerrado."
}
trap cleanup EXIT INT TERM

echo "Túnel a la base: abriendo 127.0.0.1:$PORT_DB (se reabre solo si se cae)…"
(
  while true; do
    ssh -o ControlPath=none -o ExitOnForwardFailure=yes \
      -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
      -N -L $PORT_DB:127.0.0.1:3306 "lescalona@$HOST"
    echo "Túnel a la base: se cortó; reabriendo en 3 s…"
    sleep 3
  done
) &
TUNNEL_LOOP=$!

for _ in $(seq 1 30); do
  tunnel_open && break
  sleep 0.5
done
tunnel_open || { echo "El túnel no respondió a tiempo. Revisa la conexión y la llave SSH (prueba: ssh al droplet)."; exit 1; }
echo "Túnel a la base: abierto."

if [ "$LAN" = 1 ]; then
  # Node no pisa una variable ya exportada con la del .env: HOST manda sobre el 127.0.0.1 del archivo.
  export HOST=0.0.0.0
  IP=$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)
  echo "Modo red local: el teléfono (misma wifi) llega a http://${IP:-<IP de la Mac>}:$PORT_API"
  echo "  En la app:  fvm flutter run --dart-define=API_BASE_URL=http://${IP:-<IP de la Mac>}:$PORT_API"
fi

echo "API: arrancando en http://127.0.0.1:$PORT_API con la base echronometer_test (Ctrl+C para apagar todo)…"
npm run dev
