#!/bin/bash
# Adaptado de api_eauction_v2/scripts/deploy/v2-update.sh. Actualiza el código del API 2.0 ya desplegado en la fase 1 (360_DESPLIEGUE_API2_20261213.md, repo de la app).
# Solo para cambios de código: compila en la Mac, copia `dist/` y `assets/` (las páginas públicas) al droplet y reinicia el proceso de la 2.0.
#
#   scripts/deploy/v2-update.sh            ensayo en seco: lista los archivos que cambiarían, sin tocar nada
#   scripts/deploy/v2-update.sh --apply    lo ejecuta
#
# Qué escribe en el droplet, y nada más:
#   ~/api_echronometer_v2/dist/ y assets/    el código compilado y las páginas (rsync por contenido, con --delete solo dentro de ellas)
#   PM2: reinicia api_echronometer_v2        y comprueba /health en el 4400 y que el API 1 siga respondiendo en el 4200
# No toca: el .env (y por eso tampoco el JWT: las sesiones siguen), node_modules, Node, el API 1, nginx ni ninguna base.
# Se niega si package-lock.json cambió: dependencias nuevas piden `npm ci`, y eso es otro paso.
# Conexiones SSH: 2 en el ensayo, 3 al aplicar (fail2ban corta tras 5 fallos en 10 minutos).
set -euo pipefail
cd "$(dirname "$0")/../.."

APPLY=false
[ "${1:-}" = "--apply" ] && APPLY=true

REMOTE_DIR=api_echronometer_v2
PORT=4400
HOST=$(grep -E '^DROPLET_HOST=' .env | cut -d= -f2-)
[ -n "$HOST" ] || { echo "Falta DROPLET_HOST en .env"; exit 1; }
SSH_OPTS=(-i "$HOME/.ssh/droplet_key" -o ControlPath=none -o ConnectTimeout=20)
SSH=(ssh "${SSH_OPTS[@]}" "lescalona@$HOST")
RSYNC_SSH="ssh -i $HOME/.ssh/droplet_key -o ControlPath=none -o ConnectTimeout=20"

echo "1. Compilar la 2.0 (npm run build)."
npm run build >/dev/null
[ -f dist/index.js ] || { echo "No se generó dist/index.js"; exit 1; }

echo "2. Conexión SSH 1 (solo lectura): las dependencias del droplet y el proceso."
LOCAL_LOCK=$(shasum -a 256 package-lock.json | cut -d' ' -f1)
REMOTE_INFO=$("${SSH[@]}" "sha256sum ~/$REMOTE_DIR/package-lock.json | cut -d' ' -f1; pm2 describe api_echronometer_v2 >/dev/null 2>&1 && echo pm2-ok || echo pm2-falta")
REMOTE_LOCK=$(echo "$REMOTE_INFO" | sed -n 1p)
REMOTE_PM2=$(echo "$REMOTE_INFO" | sed -n 2p)
[ "$LOCAL_LOCK" = "$REMOTE_LOCK" ] || { echo "   package-lock.json cambió: hace falta npm ci. No sigo."; exit 1; }
[ "$REMOTE_PM2" = "pm2-ok" ] || { echo "   No existe el proceso api_echronometer_v2 en PM2. No sigo."; exit 1; }
echo "   Dependencias iguales y el proceso existe."

REMOTE_RESTART=$(cat <<EOF
set -euo pipefail
pm2 restart api_echronometer_v2
for i in 1 2 3 4 5 6 7 8 9 10; do curl -fsS http://127.0.0.1:$PORT/health && break; sleep 1; done
echo
# Si tras diez intentos no responde, se dice y el script termina con error.
curl -fsS -o /dev/null http://127.0.0.1:$PORT/health || { echo "La 2.0 NO responde en el $PORT."; exit 1; }
pm2 describe api_echronometer_v2 | grep -E "status|restarts" || true
# Sin -f: solo se informa el código del API 1; una respuesta 404 en la raíz no debe cortar el script.
curl -sS -o /dev/null -w "El API 1 responde en el 4200 con: %{http_code}\n" http://127.0.0.1:4200/
EOF
)

if ! $APPLY; then
  echo "3. Conexión SSH 2 (solo lectura): qué archivos cambiarían (rsync en seco)."
  # Solo lo que cambia de contenido («<» se copia, «*deleting» se borra); «.f..t» es solo la fecha y no se copia.
  rsync -azcn --delete --itemize-changes -e "$RSYNC_SSH" dist assets "lescalona@$HOST:$REMOTE_DIR/" |
    { grep -E '^(<|\*deleting)' || echo "(ningún archivo cambia)"; } | sed 's/^/     /'
  echo
  echo "== ENSAYO EN SECO: nada se escribió en el droplet =="
  echo "Al aplicar: rsync de dist/ y assets/ con esos cambios, y luego:"
  echo "$REMOTE_RESTART" | sed 's/^/     /'
  echo
  echo "Para ejecutarlo: scripts/deploy/v2-update.sh --apply"
  exit 0
fi

echo "3. Conexión SSH 2: copiar dist/ y assets/."
rsync -azc --delete --itemize-changes -e "$RSYNC_SSH" dist assets "lescalona@$HOST:$REMOTE_DIR/" |
  { grep -E '^(<|\*deleting)' || echo "(ningún archivo cambió)"; } | sed 's/^/     /'
echo "4. Conexión SSH 3: reiniciar y comprobar."
"${SSH[@]}" "bash -s" <<<"$REMOTE_RESTART"
echo "Listo."
