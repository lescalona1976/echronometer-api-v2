#!/bin/bash
# Fase 1 del despliegue (360_DESPLIEGUE_API2_20261213.md, repo de la app): el API 2.0 en el droplet, en el 4400 y contra
# `echronometer_test`, junto al API 1, que no se toca. Adaptado de api_eauction_v2/scripts/deploy/v2-phase1.sh (9-Nov-2026).
#
#   scripts/deploy/v2-phase1.sh            ensayo en seco: compila, arma el .env y muestra lo que haría; en el droplet solo lee
#   scripts/deploy/v2-phase1.sh --apply    lo ejecuta
#
# Qué escribe en el droplet, y nada más:
#   ~/api_echronometer_v2/               el API compilado, sus dependencias y su .env (permisos 600)
#   PM2: el proceso api_echronometer_v2  con el Node 24 que ya usa eAuction 2.0, en 127.0.0.1:4400; y `pm2 save`
# No toca: el API 1, su .env, eAuction, nginx (lo hace Luis con sudo), el Node del sistema ni ninguna base.
#
# Diferencia a propósito con eAuction: NODE_ENV=production también aquí, con correo y push apagados. En modo prueba, «Reenviar
# código» devuelve el código de 6 cifras en la respuesta y no pide clave: en internet, cualquiera entraría a la copia con el correo
# de un cliente.
set -euo pipefail
cd "$(dirname "$0")/../.."

APPLY=false
[ "${1:-}" = "--apply" ] && APPLY=true
[ "$#" -le 1 ] && { [ -z "${1:-}" ] || $APPLY; } || { echo "Uso: v2-phase1.sh [--apply]"; exit 1; }

NODE_DIR=node-v24.22.2-linux-x64
APP=api_echronometer_v2
PORT=4400
export PATH="$HOME/Development/node/node-v24.22.2-darwin-arm64/bin:$PATH"
value() { grep -E "^$1=" .env | head -1 | cut -d= -f2-; }
HOST=$(value DROPLET_HOST)
[ -n "$HOST" ] || { echo "Falta DROPLET_HOST en .env"; exit 1; }
KEY=(-i "$HOME/.ssh/droplet_key" -o BatchMode=yes -o ControlPath=none -o ConnectTimeout=20)
SSH=(ssh "${KEY[@]}" "lescalona@$HOST")
SCRATCH=$(mktemp -d)
trap 'rm -rf "$SCRATCH"' EXIT

echo "1. Compilar (npm run build)."
[ "$(value DB_NAME)" = echronometer_test ] || { echo "El .env local no apunta a echronometer_test"; exit 1; }
rm -rf dist
npm run build >/dev/null
[ -f dist/index.js ] || { echo "No se generó dist/index.js"; exit 1; }

(
  umask 077
  {
    echo "NODE_ENV=production"
    echo "HOST=127.0.0.1"
    echo "PORT=$PORT"
    echo "LOG_LEVEL=info"
    echo "DB_HOST=127.0.0.1"
    echo "DB_PORT=3306"
    echo "DB_NAME=echronometer_test"
    echo "DB_USER=$(value DB_USER)"
    echo "DB_PASSWORD=$(value DB_PASSWORD)"
    echo "JWT_SECRET=$(openssl rand -base64 48 | tr -d '\n')"
    echo "EMAIL_CODE_SECRET=$(openssl rand -base64 48 | tr -d '\n')"
    echo "ACCESS_LOG_ENABLED=true"
    echo "MAIL_ENABLED=false"
    echo "PUSH_ENABLED=false"
    echo "UPLOAD_PREFIX=app/qa-v2/"
    echo "SPACES_KEY=$(value SPACES_KEY)"
    echo "SPACES_SECRET=$(value SPACES_SECRET)"
    echo "SPACES_DELETE_ENABLED=false"
    echo "OPENWEATHER_API_KEY=$(value OPENWEATHER_API_KEY)"
    echo "PUBLIC_BASE_URL=https://api.echronometer.gelfensteinfarm.com/v2"
  } >"$SCRATCH/.env"
)
for key in DB_USER DB_PASSWORD SPACES_KEY SPACES_SECRET OPENWEATHER_API_KEY; do
  grep -qE "^$key=.+" "$SCRATCH/.env" || { echo "Falta $key en el .env local"; exit 1; }
done
# El mismo API dice si la configuración vale, con un entorno limpio y antes de tocar el droplet.
env -i "$(command -v node)" --env-file="$SCRATCH/.env" --input-type=module -e "
  const { loadConfig } = await import('$PWD/dist/core/config.js');
  const c = loadConfig();
  if (c.mail.enabled || c.push.enabled || c.db.name !== 'echronometer_test' || c.files.uploadPrefix !== 'app/qa-v2/') process.exit(1);
" || { echo "La configuración de la fase 1 no es válida"; exit 1; }
echo "   .env armado y aceptado por el API: $(wc -l <"$SCRATCH/.env" | tr -d ' ') variables (los valores no se muestran)."

PRECHECK=$(
  cat <<REMOTE
set -euo pipefail
[ -x ~/node/$NODE_DIR/bin/node ] || { echo "Falta Node 24 en ~/node"; exit 1; }
echo "Node: \$(~/node/$NODE_DIR/bin/node -v) · disco libre: \$(df -h ~ | tail -1 | awk '{print \$4}') · memoria disponible: \$(free -m | awk '/^Mem/{print \$7}') MB"
if pm2 describe $APP >/dev/null 2>&1; then
  echo "PM2: $APP ya existe (se reiniciaría)"
else
  if ss -ltn | grep -q ':$PORT '; then echo "El puerto $PORT está ocupado por otro"; exit 1; fi
  echo "PM2: $APP no existe; puerto $PORT libre"
fi
# Nunca pisar un .env que ya apunta a producción.
if [ -f ~/$APP/.env ] && ! grep -q '^DB_NAME=echronometer_test\$' ~/$APP/.env; then echo "El .env del droplet ya no es el de la fase 1: usar v2-update.sh"; exit 1; fi
grep -qE '^IPGEOLOCATION_KEY=.+' ~/api_eauction_v2/.env || { echo "Falta IPGEOLOCATION_KEY en eAuction 2.0"; exit 1; }
REMOTE
)

REMOTE_START=$(
  cat <<REMOTE
set -euo pipefail
cd ~/$APP
chmod 600 .env
grep -E '^IPGEOLOCATION_KEY=' ~/api_eauction_v2/.env >> .env
export PATH=~/node/$NODE_DIR/bin:\$PATH
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
if pm2 describe $APP >/dev/null 2>&1; then
  pm2 restart $APP >/dev/null
else
  # PM2 lanza el binario de Node 24 directo, como eAuction 2.0: su cargador corre en el Node 18 del sistema.
  pm2 start ~/node/$NODE_DIR/bin/node --name $APP --interpreter none --cwd ~/$APP -- --env-file=.env dist/index.js >/dev/null
fi
pm2 save >/dev/null
for i in 1 2 3 4 5 6 7 8 9 10; do curl -fsS -o /dev/null http://127.0.0.1:$PORT/health 2>/dev/null && break; sleep 1; done
curl -fsS http://127.0.0.1:$PORT/health || { echo "El 2.0 NO responde: pm2 logs $APP"; exit 1; }
echo
curl -sS -o /dev/null -w 'Base (correo inexistente, se espera 404): %{http_code}\n' -H 'Content-Type: application/json' -d '{"email":"nadie-fase1@example.invalid"}' http://127.0.0.1:$PORT/auth/password/forgot
curl -sS -o /dev/null -w 'Página de privacidad (se espera 200): %{http_code}\n' http://127.0.0.1:$PORT/privacypolicy
pm2 describe $APP | grep -E 'status|restarts' || true
curl -sS -o /dev/null -w 'El API 1 responde en el 4200 con: %{http_code}\n' http://127.0.0.1:4200/api/help/fetchallhelp
REMOTE
)

FILES=(dist assets migrations package.json package-lock.json)
echo "2. Comprobar el droplet (solo lectura)."
"${SSH[@]}" "bash -s" <<<"$PRECHECK" | sed 's/^/   /'

if ! $APPLY; then
  echo
  echo "== ENSAYO EN SECO: nada se escribió en el droplet =="
  echo "3. Copiaría a ~/$APP/: ${FILES[*]} y el .env (600)."
  echo "4. Y ejecutaría:"
  sed 's/^/     /' <<<"$REMOTE_START"
  exit 0
fi

echo "3. Copiar."
rsync -az --delete -e "ssh ${KEY[*]}" "${FILES[@]}" "$SCRATCH/.env" "lescalona@$HOST:$APP/"
echo "4. Dependencias, PM2 y pruebas."
"${SSH[@]}" "bash -s" <<<"$REMOTE_START"
echo "Listo. Falta nginx (Luis, con sudo): 360_DESPLIEGUE_API2_20261213.md, § 6."
