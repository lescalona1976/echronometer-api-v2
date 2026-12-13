#!/bin/bash
# Fase 2: el API 2.0 pasa de `echronometer_test` a la base de producción `echronometer` (360_DESPLIEGUE_API2_20261213.md, repo de la
# app). Adaptado de api_eauction_v2/scripts/deploy/v2-phase2.sh (19-Nov-2026). Un paso por vez, cada uno con su ensayo y el sí de Luis.
#
#   scripts/deploy/v2-phase2.sh <paso>            ensayo en seco: no escribe nada
#   scripts/deploy/v2-phase2.sh <paso> --apply    lo ejecuta
#
# Pasos, en este orden:
#   upload         copia v2-migrate.sh y sus sumas a ~/api_echronometer_v2/deploy y compara el md5
#   backup         respaldo completo de `echronometer` en ~/backups (600)
#   rehearse       las migraciones en una copia nueva, `echronometer_ensayo`, hecha con ese respaldo
#   migrate        las mismas en producción. Exige el respaldo y el ensayo de hoy
#   limits         las 3 excepciones de aparatos (Luis y Karelis 2, Iván 3; doc 01, 10-Dic), tomadas de echronometer_test
#   dbuser         el usuario de MySQL del 2.0, eChronometerV2@localhost, sin root. Su clave nace y se queda en el droplet
#   env            el .env pasa a producción: base, usuario, secretos nuevos, correo, push y carpeta de archivos. Reinicia y comprueba
#   rehearse-drop  borra la copia del ensayo
# Para volver atrás:
#   rollback       devuelve el .env de la fase 1 y reinicia. Las migraciones se quedan: son aditivas
#   undo-triggers  quita los 10 triggers de producción
#   stop-api       apaga solo el API 2.0
#
# No toca: el API 1, su .env, el panel, eAuction ni nginx. El borrado en Spaces sigue apagado mientras viva la 2.3.1.
set -euo pipefail
cd "$(dirname "$0")/../.."

STEP="${1:-}"
APPLY=false
[ "${2:-}" = "--apply" ] && APPLY=true
[ "$#" -le 2 ] && { [ -z "${2:-}" ] || $APPLY; } || { echo "Uso: ver la cabecera."; exit 1; }
FLAG=""
$APPLY && FLAG="--apply"

APP=api_echronometer_v2
HOST=$(grep -E '^DROPLET_HOST=' .env | cut -d= -f2-)
[ -n "$HOST" ] || { echo "Falta DROPLET_HOST en .env"; exit 1; }
KEY=(-i "$HOME/.ssh/droplet_key" -o BatchMode=yes -o ControlPath=none -o ConnectTimeout=20 -o ServerAliveInterval=15)
SSH=(ssh "${KEY[@]}" "lescalona@$HOST")
STAMP=$(TZ=America/Costa_Rica date +%Y%m%d)
LOCAL=scripts/deploy/droplet
mode() { if $APPLY; then echo "== APLICANDO: $STEP =="; else echo "== ENSAYO EN SECO: $STEP (no se escribe nada) =="; fi; }
# Lo que corre en el droplet va en heredocs entre comillas: nada se expande en la Mac.
remote() { "${SSH[@]}" "APPLY=$APPLY STAMP=$STAMP APP=$APP bash -s"; }

# El script del droplet tiene que ser el de este repo, siempre.
same_script() {
  local here there
  here=$(cat "$LOCAL/v2-migrate.sh" "$LOCAL/migrations.sha256" | md5 -q)
  there=$("${SSH[@]}" "cat ~/$APP/deploy/v2-migrate.sh ~/$APP/deploy/migrations.sha256 2>/dev/null | md5sum | cut -d' ' -f1")
  [ "$here" = "$there" ] || { echo "El script del droplet no es el de este repo: paso upload."; exit 1; }
}

case "$STEP" in
upload)
  mode
  (cd migrations && shasum -a 256 --check --quiet "../$LOCAL/migrations.sha256") || { echo "Las migraciones del repo no son las revisadas."; exit 1; }
  echo "Copia $LOCAL/{v2-migrate.sh,migrations.sha256} y migrations/ a ~/$APP/."
  $APPLY || exit 0
  rsync -azc -e "ssh ${KEY[*]}" "$LOCAL/" "lescalona@$HOST:$APP/deploy/"
  rsync -azc -e "ssh ${KEY[*]}" migrations/ "lescalona@$HOST:$APP/migrations/"
  same_script
  echo "Copiado; md5 iguales."
  ;;

backup)
  mode
  remote <<'REMOTE'
set -euo pipefail
file=~/backups/echronometer_full.backup_${STAMP}_antes_del_api2.sql.gz
[ ! -e "$file" ] || { echo "Ya existe $file: no se pisa."; exit 1; }
echo "Destino: $file · libre: $(df -h ~ | tail -1 | awk '{print $4}')"
[ "$APPLY" = true ] || { echo 'Haría: mysqldump --single-transaction de echronometer, con rutinas y triggers, sin bloquear a nadie.'; exit 0; }
umask 077
trap 'rm -f "$file.part"' EXIT
mysqldump --single-transaction --quick --routines --events --triggers --no-tablespaces --hex-blob --set-gtid-purged=OFF echronometer | gzip >"$file.part"
gzip -t "$file.part"
gunzip -c "$file.part" | tail -1 | grep '^-- Dump completed' >/dev/null || { echo 'El respaldo quedó incompleto.'; exit 1; }
mv "$file.part" "$file"
echo "Respaldo: $(du -h "$file" | cut -f1) · tablas: $(gunzip -c "$file" | grep -c '^CREATE TABLE')"
REMOTE
  ;;

rehearse | rehearse-drop | undo-triggers | migrate)
  same_script
  [ "$STEP" = migrate ] && STEP=prod
  "${SSH[@]}" "bash ~/$APP/deploy/v2-migrate.sh $STEP $FLAG"
  ;;

limits)
  mode
  remote <<'REMOTE'
set -euo pipefail
state=$(mysql -N -e "SELECT CONCAT_WS(' ', COUNT(*), SUM(l.maxDevices = 2), SUM(l.maxDevices = 3), SUM(p.status = 1)) FROM echronometer_test.user_device_limit l LEFT JOIN echronometer.user p ON p.id = l.idUser")
echo "Cuentas, con 2, con 3, activas en producción (se espera 3 2 1 3): $state"
[ "$state" = '3 2 1 3' ] || { echo 'No son las 3 cuentas esperadas.'; exit 1; }
[ "$APPLY" = true ] || { echo 'Haría: copiar esas 3 filas a echronometer.user_device_limit.'; exit 0; }
mysql -e "INSERT INTO echronometer.user_device_limit (idUser, maxDevices, notes) SELECT idUser, maxDevices, 'Luis, 10-Dic-2026' FROM echronometer_test.user_device_limit"
echo "En producción: $(mysql -N -e 'SELECT COUNT(*) FROM echronometer.user_device_limit')"
REMOTE
  ;;

dbuser)
  mode
  remote <<'REMOTE'
set -euo pipefail
secret=~/.echronometer_v2_db
[ "$(mysql -N -e "SELECT COUNT(*) FROM mysql.user WHERE user = 'eChronometerV2'")" = 0 ] || { echo 'eChronometerV2 ya existe: no se toca.'; exit 1; }
[ ! -e "$secret" ] || { echo "Ya existe $secret: no se pisa."; exit 1; }
[ "$APPLY" = true ] || { echo "Haría: clave al azar en $secret (600), CREATE USER 'eChronometerV2'@'localhost' y GRANT SELECT, INSERT, UPDATE, DELETE ON echronometer.*"; exit 0; }
umask 077
# La política del servidor es MEDIUM: mayúscula, minúscula, número y un carácter especial. El sufijo fijo asegura los cuatro.
random=$(openssl rand -hex 20)
printf '%s-Q7x' "$random" >"$secret"
unset random
[ "$(wc -c <"$secret")" = 44 ] || { rm -f "$secret"; echo 'La clave no salió de 44 caracteres.'; exit 1; }
# La clave entra por la entrada estándar y no por la línea de comandos: no se ve en la lista de procesos.
if ! mysql <<SQL; then
CREATE USER 'eChronometerV2'@'localhost' IDENTIFIED BY '$(cat "$secret")';
GRANT SELECT, INSERT, UPDATE, DELETE ON echronometer.* TO 'eChronometerV2'@'localhost';
SQL
  echo "No quedó bien. La clave sigue en $secret: mirar si el usuario existe antes de repetir."
  exit 1
fi
mysql -N -e "SHOW GRANTS FOR 'eChronometerV2'@'localhost'"
echo "Entra y lee: caballos = $(MYSQL_PWD=$(cat "$secret") mysql --no-defaults -u eChronometerV2 -h 127.0.0.1 echronometer -N -e 'SELECT COUNT(*) FROM horse')"
REMOTE
  ;;

env)
  mode
  remote <<'REMOTE'
set -euo pipefail
cd ~/"$APP"
backup=.env.backup_${STAMP}_fase2
export FIREBASE=$HOME/api_echronometer/config/firebase-service-account.json
[ ! -e "$backup" ] || { echo "Ya existe $backup: no se pisa."; exit 1; }
[ -r "$FIREBASE" ] || { echo 'No se lee la cuenta de servicio de Firebase.'; exit 1; }
ready=$(mysql -N -e "SELECT CONCAT_WS(' ', (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'echronometer' AND TABLE_NAME IN ('user_session', 'sync_tombstone', 'workoutcomment', 'live')), (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = 'echronometer' AND TRIGGER_NAME LIKE 'trg%'))")
echo "Producción migrada (se espera 4 10): $ready"
if [ "$APPLY" = true ]; then
  [ "$ready" = '4 10' ] || { echo 'Primero el paso migrate.'; exit 1; }
  [ -s ~/.echronometer_v2_db ] || { echo 'Primero el paso dbuser.'; exit 1; }
  cp -p .env "$backup"
fi
export APPLY APP
python3 - <<'PY'
import os, pathlib, re, secrets
home = pathlib.Path.home()
api1 = home / 'api_echronometer/src'
# La cuenta de correo y las copias del API 1, tal cual (doc 01, 7-Dic, punto 2). Se leen aquí y nunca se imprimen enteras.
source = (api1 / 'libs/nodemailer.js').read_text()
user = re.search(r"\buser:[^,\n]*?['\"]([^'\"\s]+@[^'\"\s]+)['\"]", source)
password = re.search(r"\bpass:[^,\n]*?['\"]([^'\"]+)['\"]", source)
if not (user and password):
    raise SystemExit('No se encontró la cuenta de correo del API 1: no sigo.')
copies = re.findall(r"\bbcc:\s*`([^`]+)`", (api1 / 'controllers/user.controller.js').read_text())
if len(copies) != 2 or any('$' in c for c in copies):
    raise SystemExit(f'Se esperaban 2 listas de copias en el API 1 y hay {len(copies)}: no sigo.')
signup, support = [', '.join(x.strip() for x in c.split(',') if x.strip()) for c in copies]
mask = lambda text: re.sub(r'([A-Za-z0-9])[A-Za-z0-9._%+-]*@', r'\1***@', text)
secret = home / '.echronometer_v2_db'
values = {
    'NODE_ENV': 'production',
    'DB_NAME': 'echronometer',
    'DB_USER': 'eChronometerV2',
    'DB_PASSWORD': secret.read_text().strip() if secret.exists() else '',
    # Nuevos: la copia y producción tienen los mismos ids de usuario, y un token de la fase 1 no debe valer aquí.
    'JWT_SECRET': secrets.token_urlsafe(48),
    'EMAIL_CODE_SECRET': secrets.token_urlsafe(48),
    'UPLOAD_PREFIX': 'app/',
    'MAIL_ENABLED': 'true',
    'SMTP_HOST': 'smtp.gmail.com',
    'SMTP_PORT': '465',
    'SMTP_USER': user.group(1),
    # Entre comillas: la clave de aplicación lleva espacios; las copias, comas.
    'SMTP_PASSWORD': f'"{password.group(1)}"',
    'MAIL_FROM': f"'\"EQUITIME CHRONOMETER\" <{user.group(1)}>'",
    'ADMIN_SIGNUP_BCC': f'"{signup}"',
    'SUPPORT_BCC': f'"{support}"',
    'PUSH_ENABLED': 'true',
    'FIREBASE_SERVICE_ACCOUNT_PATH': os.environ['FIREBASE'],
}
print('Correo: ' + mask(user.group(1)) + ' · copia de altas: ' + mask(signup) + ' · copia de soporte: ' + mask(support))
print('Cambian: ' + ', '.join(values))
if os.environ['APPLY'] == 'true':
    path = home / os.environ['APP'] / '.env'
    lines = [line for line in path.read_text().splitlines() if line.split('=', 1)[0] not in values]
    path.write_text('\n'.join(lines + [f'{k}={v}' for k, v in values.items()]) + '\n')
PY
[ "$APPLY" = true ] || { echo 'Haría: respaldo del .env, esos cambios, pm2 restart y las comprobaciones.'; exit 0; }
chmod 600 .env "$backup"
grep -E '^(NODE_ENV|DB_NAME|DB_USER|MAIL_ENABLED|PUSH_ENABLED|UPLOAD_PREFIX|SPACES_DELETE_ENABLED)=' .env
pm2 restart "$APP" >/dev/null
for i in 1 2 3 4 5 6 7 8 9 10; do curl -fsS -o /dev/null http://127.0.0.1:4400/health 2>/dev/null && break; sleep 1; done
curl -fsS http://127.0.0.1:4400/health || { echo 'El 2.0 NO responde: paso rollback.'; exit 1; }
echo
code=$(curl -sS -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -d '{"email":"nadie-fase2@example.invalid"}' http://127.0.0.1:4400/auth/password/forgot)
echo "Base (correo inexistente, se espera 404): $code"
curl -sS -o /dev/null -w 'El API 1 responde en el 4200 con: %{http_code}\n' http://127.0.0.1:4200/api/help/fetchallhelp
[ "$code" = 404 ] || { echo 'El 2.0 no llega bien a la base: paso rollback.'; exit 1; }
REMOTE
  ;;

rollback)
  mode
  remote <<'REMOTE'
set -euo pipefail
cd ~/"$APP"
backup=$(find . -maxdepth 1 -name '.env.backup_*_fase2' | sort | tail -1)
[ -n "$backup" ] || { echo 'No hay respaldo del .env.'; exit 1; }
echo "Devuelve $backup:"
grep -E '^(NODE_ENV|DB_NAME|DB_USER|MAIL_ENABLED|PUSH_ENABLED)=' "$backup"
[ "$APPLY" = true ] || exit 0
cp -p "$backup" .env
pm2 restart "$APP" >/dev/null
for i in 1 2 3 4 5 6 7 8 9 10; do curl -fsS -o /dev/null http://127.0.0.1:4400/health 2>/dev/null && break; sleep 1; done
curl -fsS http://127.0.0.1:4400/health
echo
REMOTE
  ;;

stop-api)
  mode
  remote <<'REMOTE'
set -euo pipefail
pm2 describe "$APP" | grep -E 'status|restarts'
[ "$APPLY" = true ] || { echo "Haría: pm2 stop $APP. Los teléfonos con la 2.5 siguen guardando en el teléfono."; exit 0; }
pm2 stop "$APP" >/dev/null
pm2 describe "$APP" | grep -E 'status'
REMOTE
  ;;

*)
  sed -n '2,25p' "$0"
  exit 1
  ;;
esac
