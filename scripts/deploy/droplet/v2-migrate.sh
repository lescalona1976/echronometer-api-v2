#!/bin/bash
# Las 10 migraciones del API 2.0, en su orden, sobre una copia nueva (ensayo) o sobre producción (360_DESPLIEGUE_API2_20261213.md).
# El ensayo y producción corren ESTE MISMO archivo: lo que se ensayó es lo que se aplica.
#
# Corre en el droplet, con el MySQL de ~/.my.cnf (root: los triggers lo necesitan). Lo lanza scripts/deploy/v2-phase2.sh desde la Mac.
#
#   v2-migrate.sh rehearse            en seco: dice qué haría
#   v2-migrate.sh rehearse --apply    crea `echronometer_ensayo` con el respaldo de hoy, la migra, la compara con `echronometer_test`
#                                     y prueba en ella, en una transacción que se deshace, lo que hace el API 1. Producción no se toca
#   v2-migrate.sh rehearse-drop [--apply]   borra SOLO `echronometer_ensayo`
#   v2-migrate.sh prod                en seco: comprueba producción, sin escribir
#   v2-migrate.sh prod --apply        migra `echronometer`. Exige el respaldo de hoy y el ensayo terminado con los mismos archivos
#   v2-migrate.sh undo-triggers [--apply]   quita los 10 triggers trg_* de producción: lo primero si el API 1 fallara
#
# Cada ALTER espera como mucho 10 s un bloqueo y después se aparta 5 s, hasta 6 veces: así la 2.3.1 nunca hace cola más de 10 s
# detrás de él (el servidor espera hasta un año por omisión). Códigos de salida: 0 bien; 1 no se empezó (precondición); 2 se paró a medias o no cuadra la comprobación.
set -euo pipefail

STEP="${1:-}"
APPLY=false
[ "${2:-}" = "--apply" ] && APPLY=true
[ "$#" -le 2 ] && { [ -z "${2:-}" ] || $APPLY; } || { echo "Uso: ver la cabecera."; exit 1; }

PROD=echronometer
COPY=echronometer_ensayo
CERTIFIED=echronometer_test
HERE="$(cd "$(dirname "$0")" && pwd)"
MIGRATIONS="${MIGRATIONS:-$HOME/api_echronometer_v2/migrations}"
BACKUPS="${BACKUPS:-$HOME/backups}"
STAMP="${STAMP:-$(TZ=America/Costa_Rica date +%Y%m%d)}"
BACKUP="$BACKUPS/echronometer_full.backup_${STAMP}_antes_del_api2.sql.gz"
MARK="$BACKUPS/ensayo_api2_${STAMP}.ok"
# Solo para probar el script en la Mac; en el droplet queda vacío y manda ~/.my.cnf.
read -r -a OPTS <<<"${MYSQL_OPTS:-}"

ORDER=(001_access 002_horses 003_workouts 002c_003c_updated_from_last_change 002b_horses_triggers 003b_workouts_triggers
  004_workout_utc_offset 005_notifications 005b_notifications_old_read 006_live)
NEW_TABLES="'app_version_policy','device_limit_config','email_verification_code','live','livefile','livehorse','liveviewer','sync_tombstone','user_device_block_log','user_device_limit','user_password_reset','user_refresh_token','user_session','workoutcomment'"
TRIGGERS="'trg_horse_version','trg_userhorse_version','trg_userhorse_first_access','trg_userhorse_tombstone','trg_horse_tombstone','trg_workout_version','trg_workouttime_touch_insert','trg_workouttime_touch_update','trg_workout_tombstone','trg_workout_horse_change'"
# Las tablas viejas que cambian, más los lapsos: ninguna columna vieja puede quedar distinta.
TOUCHED="accesslog horse userhorse sharehorse workout workouttime userhorseworkout shareworkout notification"

stop() { echo "NO SIGO: $1"; exit 1; }
broken() { echo "SE PARÓ: $1"; exit 2; }
CLIENT=(mysql ${OPTS[@]+"${OPTS[@]}"} --default-character-set=utf8mb4)
q() { "${CLIENT[@]}" --batch --skip-column-names --init-command='SET SESSION transaction_read_only = 1, group_concat_max_len = 1000000' <<<"$1"; }
w() { "${CLIENT[@]}" --database="$1" --init-command='SET SESSION lock_wait_timeout = 10, innodb_lock_wait_timeout = 10'; }
db_exists() { [ "$(q "SELECT COUNT(*) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = '$1'")" = 1 ]; }
seconds() { date +%s; }

check_files() {
  (cd "$MIGRATIONS" && sha256sum --check --strict --quiet "$HERE/migrations.sha256") || stop "las migraciones no son las revisadas."
  [ "$(wc -l <"$HERE/migrations.sha256" | tr -d ' ')" = "${#ORDER[@]}" ] || stop "la lista de migraciones no tiene ${#ORDER[@]}."
  for name in "${ORDER[@]}"; do grep -q "  $name.sql\$" "$HERE/migrations.sha256" || stop "falta la suma de $name."; done
  if grep -hvE '^[[:space:]]*--' "$MIGRATIONS"/*.sql | grep -iE '^[[:space:]]*USE[[:space:]]|echronometer(_test)?[`]?\.' >/dev/null; then stop "una migración nombra una base."; fi
  echo "Migraciones: las ${#ORDER[@]} revisadas, sin cambios."
}

# Nada de la 2.0 puede existir ya: estas migraciones se aplican una sola vez y enteras.
check_clean() {
  local state
  state=$(q "SELECT CONCAT_WS(' ',
    (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = '$1' AND TABLE_NAME IN ($NEW_TABLES)),
    (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = '$1' AND COLUMN_NAME IN ('deviceId','updatedAt','version','firstAccessAt','accessChangedAt','tokenHash','utcOffset','archivedAt') AND TABLE_NAME NOT IN ($NEW_TABLES)),
    (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = '$1' AND TRIGGER_NAME LIKE 'trg%'),
    (SELECT COUNT(*) FROM (SELECT 1 FROM $1.userhorse GROUP BY idUser, idHorse HAVING COUNT(*) > 1) d))")
  echo "$1 · tablas nuevas, columnas nuevas, triggers nuevos, accesos repetidos: $state"
  [ "$state" = "0 0 0 0" ] || stop "$1 no está como se espera (0 0 0 0)."
  q 'SELECT CURRENT_USER()' | grep -q '^root@' || stop "la sesión no es root."
}

# Una huella por tabla con las columnas de ANTES. `notification.status` queda fuera: la 005b lo cambia a propósito.
columns_of() {
  local table
  for table in $TOUCHED; do
    q "SELECT CONCAT('$table ', GROUP_CONCAT(CONCAT('IFNULL(MD5(\`', COLUMN_NAME, '\`), ''~'')') ORDER BY ORDINAL_POSITION SEPARATOR ', '))
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = '$1' AND TABLE_NAME = '$table' AND NOT (TABLE_NAME = 'notification' AND COLUMN_NAME = 'status')"
  done
}
fingerprint() { # $1 base, $2 archivo con las columnas
  local table list
  while read -r table list; do
    q "SELECT '$table', COUNT(*), COALESCE(BIT_XOR(CAST(CONV(LEFT(MD5(CONCAT_WS('|', $list)), 16), 16, 10) AS UNSIGNED)), 0) FROM $1.$table"
  done <"$2"
}

# Las 3 funciones de la base no declaran DETERMINISTIC y el servidor no deja crearlas con el binlog encendido. Como el 7-Dic
# (echronometer_test_y_usuarios_v1.sh, paso load): el permiso se abre solo durante la carga y vuelve a su valor al salir, también
# si falla. La copia no va al binlog.
load_copy() (
  trust=$(q 'SELECT @@GLOBAL.log_bin_trust_function_creators')
  trap '"${CLIENT[@]}" -e "SET GLOBAL log_bin_trust_function_creators = $trust"; echo "log_bin_trust_function_creators: $(q "SELECT @@GLOBAL.log_bin_trust_function_creators") (antes $trust)"' EXIT
  "${CLIENT[@]}" -e 'SET GLOBAL log_bin_trust_function_creators = 1'
  { echo 'SET SESSION sql_log_bin = 0;'; gunzip -c "$BACKUP"; } | "${CLIENT[@]}" --database="$COPY"
)

# Una sentencia por vez, como test-db.mjs: se separan por «;» al final de la línea, sin los comentarios. MySQL 8 aplica cada ALTER
# entero o no lo aplica; si la tabla está ocupada (1205), se repite esa misma sentencia y no queda nada a medias.
apply_file() { # $1 base, $2 archivo, $3 nombre
  local db="$1" statement="" line try output count=0
  while IFS= read -r line || [ -n "$line" ]; do
    [[ "$line" =~ ^[[:space:]]*(--.*)?$ ]] && continue
    statement+="$line"$'\n'
    [[ "$line" =~ \;[[:space:]]*$ ]] || continue
    for try in 1 2 3 4 5 6; do
      if output=$(w "$db" <<<"$statement" 2>&1); then break; fi
      if ! grep -q '^ERROR 1205 ' <<<"$output" || [ "$try" = 6 ]; then
        echo "$output"
        broken "$3, después de $count sentencias bien: $(head -1 <<<"$statement"). Lo anterior quedó y no estorba al API 1; no repetir sin mirar."
      fi
      echo "  $3: la tabla está ocupada; intento $((try + 1)) en 5 s."
      sleep 5
    done
    count=$((count + 1))
    statement=""
  done <"$2"
  [ -z "$statement" ] || broken "$3 termina sin «;»."
  echo "  $3: $count sentencias"
}

migrate() { # $1 base
  local db="$1" name file cutoff
  cutoff=$(q 'SELECT NOW()')
  for name in "${ORDER[@]}"; do
    file="$MIGRATIONS/$name.sql"
    if [ "$name" = 005b_notifications_old_read ]; then
      # El corte es ahora, en la hora del servidor: el archivo trae la del ensayo del 11-Dic.
      [ "$(grep -c "'2026-12-11 22:00:00'" "$file")" = 1 ] || broken "la 005b no tiene el corte esperado."
      sed "s/'2026-12-11 22:00:00'/'$cutoff'/" "$file" >"$WORK/005b.sql"
      file="$WORK/005b.sql"
    fi
    apply_file "$db" "$file" "$name"
  done
}

structure() { # la estructura entera de una base, para compararla con la certificada
  q "SELECT 'columna', TABLE_NAME, COLUMN_NAME, ORDINAL_POSITION, COLUMN_TYPE, IS_NULLABLE, COALESCE(COLUMN_DEFAULT, 'NULL'), EXTRA, COALESCE(COLLATION_NAME, '-') FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = '$1'
     UNION ALL SELECT 'indice', TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX, COLUMN_NAME, NON_UNIQUE, '', '', '' FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = '$1'
     UNION ALL SELECT 'llave', r.TABLE_NAME, r.CONSTRAINT_NAME, 0, r.REFERENCED_TABLE_NAME, r.DELETE_RULE, r.UPDATE_RULE, '', '' FROM information_schema.REFERENTIAL_CONSTRAINTS r WHERE r.CONSTRAINT_SCHEMA = '$1'
     UNION ALL SELECT 'trigger', EVENT_OBJECT_TABLE, TRIGGER_NAME, ACTION_ORDER, ACTION_TIMING, EVENT_MANIPULATION, MD5(ACTION_STATEMENT), DEFINER, '' FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = '$1'" | sort
}

verify() { # $1 base, $2 carpeta con la huella de antes
  local state
  state=$(q "SELECT CONCAT_WS(' ',
    (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = '$1' AND TABLE_NAME IN ($NEW_TABLES)),
    (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = '$1' AND TRIGGER_NAME IN ($TRIGGERS)),
    (SELECT COUNT(*) FROM $1.device_limit_config), (SELECT COUNT(*) FROM $1.app_version_policy),
    (SELECT COUNT(*) FROM $1.userhorse WHERE firstAccessAt IS NULL AND registerDate IS NOT NULL),
    (SELECT COUNT(*) FROM $1.workout WHERE updatedAt > lastAccessDate + INTERVAL 1 SECOND),
    (SELECT COUNT(*) FROM $1.horse WHERE updatedAt > lastAccessDate + INTERVAL 1 SECOND))")
  echo "Tablas, triggers, ranuras, versión; y sin primer acceso, trabajos y caballos con fecha del despliegue: $state"
  [ "$state" = "14 10 2 4 0 0 0" ] || broken "se esperaba 14 10 2 4 0 0 0."
  structure "$1" >"$2/structure"
  if db_exists "$CERTIFIED"; then
    structure "$CERTIFIED" >"$2/certified"
    if diff "$2/certified" "$2/structure" >"$2/diff"; then echo "Estructura: igual a $CERTIFIED, la certificada."; else
      echo "Estructura: DISTINTA de $CERTIFIED (< certificada, > esta):"
      head -40 "$2/diff"
      broken "la estructura no es la certificada."
    fi
  fi
  fingerprint "$1" "$2/columns" >"$2/after"
  if diff "$2/before" "$2/after" >"$2/data"; then echo "Datos viejos: idénticos en las 9 tablas (filas y columnas)."; else
    echo "Datos viejos: cambió algo entre las dos lecturas:"
    cat "$2/data"
    [ "$1" = "$PROD" ] && echo "En producción puede ser alguien trabajando en la 2.3.1 en ese momento: comparar el número de filas y mirar." || broken "en la copia nadie más escribe."
  fi
}

# Lo que hace el API 1 sobre estas tablas, con sus mismas sentencias, en una transacción que se deshace. Solo en la copia.
like_api1() {
  local out
  out=$("${CLIENT[@]}" --database="$COPY" --batch --skip-column-names <<'SQL'
START TRANSACTION;
SET @u = (SELECT id FROM user WHERE status = 1 ORDER BY id LIMIT 1), @o = (SELECT id FROM user WHERE status = 1 ORDER BY id DESC LIMIT 1);
SET @h = UUID(), @h2 = UUID(), @w = UUID(), @t = UUID();
INSERT INTO horse (id, name, registrationNumber, gender, color, breed, sire, dame, createdBy, updatedBy) VALUES (@h, 'ensayo', '', 'colt', '', 'Thoroughbred', '', '', @u, @u), (@h2, 'ensayo 2', '', 'colt', '', 'Thoroughbred', '', '', @u, @u);
INSERT INTO userhorse (id, idUser, idHorse, customColor, accessType, isNew, isFavorite, createdBy) VALUES (UUID(), @u, @h, '', 'Owner', 0, 0, @u), (UUID(), @u, @h2, '', 'Owner', 0, 0, @u);
INSERT INTO userhorse (id, idUser, idHorse, customColor, accessType, isNew, isFavorite, createdBy) VALUES (UUID(), @o, @h, '', 'Guest', 1, 0, @u) ON DUPLICATE KEY UPDATE accessType = VALUES(accessType), isNew = 1;
INSERT INTO userhorse (id, idUser, idHorse, customColor, accessType, isNew, isFavorite, createdBy) VALUES (UUID(), @o, @h, '', 'Trainer', 1, 0, @u) ON DUPLICATE KEY UPDATE accessType = VALUES(accessType), isNew = 1;
SELECT 'acceso repetido actualiza', COUNT(*) = 1 AND MAX(accessType) = 'Trainer' FROM userhorse WHERE idUser = @o AND idHorse = @h;
INSERT INTO workout (id, idHorse, date, trainer, jockey, racecourse, surface, distance, workoutType, workoutTime, speed, trackCondition, weatherData, media, customColor, isCalendar, comments, isVisibleComments, sessionId, actualDistanceFurlongs, createdBy, updatedBy) VALUES (@w, @h, NOW(), '', '', '', 'Dirt', '05 Furlongs', 'Breezing', '', NULL, 'good', NULL, NULL, '', 0, '', 0, NULL, NULL, @u, @u);
INSERT INTO workouttime (id, idWorkout, lap, time, total, speed) VALUES (@t, @w, '01', '00:00:12.50', '00:00:12.50', NULL);
UPDATE workouttime SET lap = '01', time = '00:00:13.00', total = '00:00:13.00', speed = NULL WHERE id = @t AND idWorkout = @w;
SELECT 'lapso nuevo y corregido suben la version', version = 3 FROM workout WHERE id = @w;
SELECT 'velocidad del lapso', speed > 0 FROM workouttime WHERE id = @t;
UPDATE workout SET idHorse = @h2, lastAccessDate = CURRENT_TIMESTAMP WHERE id = @w;
SELECT 'cambio de caballo avisa a quien lo pierde', COUNT(*) = 1 FROM sync_tombstone WHERE entity = 'workout' AND entityId = @w AND idUser = @o;
UPDATE horse SET name = 'ensayo b', lastAccessDate = CURRENT_TIMESTAMP WHERE id = @h;
SELECT 'caballo sube la version', version = 2 FROM horse WHERE id = @h;
DELETE FROM userhorseworkout WHERE idWorkout = @w;
DELETE FROM workouttime WHERE idWorkout IN (SELECT id FROM workout WHERE idHorse = @h2);
DELETE FROM workout WHERE idHorse = @h2;
SELECT 'borrar el trabajo deja la copia', COUNT(*) = 1 FROM sync_tombstone WHERE entity = 'workout' AND entityId = @w AND payload IS NOT NULL;
DELETE FROM userhorse WHERE idUser = @u AND idHorse = @h;
DELETE FROM horse WHERE createdBy = @u AND id IN (@h, @h2) AND NOT EXISTS (SELECT 1 FROM userhorse uh WHERE uh.idHorse = horse.id AND uh.idUser != @u);
SELECT 'borrar caballo propio, el compartido queda', COUNT(*) = 1 FROM horse WHERE id IN (@h, @h2);
INSERT INTO accesslog (id, idUser, status) VALUES (UUID(), @u, 'ensayo');
INSERT INTO notification (idUser, idNotification, title, body, payload, token, registerDate, lastAccessDate, status) VALUES (@u, 'ensayo', '', '', '', '', NOW(), NOW(), 0);
ROLLBACK;
SQL
  ) || broken "una sentencia del API 1 falló sobre la base migrada."
  sed 's/^/  /' <<<"$out"
  [ "$(grep -c $'\t1$' <<<"$out")" = 7 ] || broken "se esperaban 7 comprobaciones en 1."
  echo "El API 1 sigue igual sobre la base migrada: 7 de 7, y todo deshecho."
}

$APPLY && echo "== APLICANDO: $STEP ==" || echo "== ENSAYO EN SECO: $STEP (no se escribe nada) =="

case "$STEP" in
rehearse)
  check_files
  check_clean "$PROD"
  db_exists "$COPY" && stop "ya existe $COPY: primero rehearse-drop."
  if ! $APPLY; then
    [ -s "$BACKUP" ] && echo "Respaldo de hoy: $BACKUP" || echo "Falta el respaldo de hoy ($BACKUP): paso backup."
    echo "Haría: crear $COPY, cargarla con ese respaldo, las ${#ORDER[@]} migraciones, las comprobaciones y las sentencias del API 1."
    exit 0
  fi
  [ -s "$BACKUP" ] || stop "falta el respaldo de hoy: $BACKUP."
  "${CLIENT[@]}" -e "CREATE DATABASE $COPY CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci"
  start=$(seconds)
  load_copy || broken "no se cargó la copia."
  echo "Copia cargada en $(($(seconds) - start)) s."
  check_clean "$COPY"
  DB="$COPY"
  ;;
prod)
  check_files
  check_clean "$PROD"
  OPEN=$(q 'SELECT COUNT(*) FROM information_schema.INNODB_TRX WHERE trx_mysql_thread_id <> CONNECTION_ID()')
  echo "Transacciones abiertas en el servidor: $OPEN"
  [ -s "$BACKUP" ] && echo "Respaldo de hoy: $BACKUP ($(du -h "$BACKUP" | cut -f1))" || { $APPLY && stop "falta el respaldo de hoy."; echo "Falta el respaldo de hoy."; }
  if [ -s "$MARK" ] && cmp -s "$MARK" "$HERE/migrations.sha256"; then echo "Ensayo de hoy: bien, con estos mismos archivos."; else
    $APPLY && stop "falta el ensayo de hoy con estos archivos."
    echo "Falta el ensayo de hoy."
  fi
  if ! $APPLY; then
    echo "Haría: las ${#ORDER[@]} migraciones en $PROD y las comprobaciones."
    exit 0
  fi
  [ "$OPEN" = 0 ] || stop "hay transacciones abiertas: esperar un momento y repetir."
  DB="$PROD"
  ;;
rehearse-drop)
  db_exists "$COPY" || stop "no existe $COPY."
  $APPLY || { echo "Haría: DROP DATABASE $COPY"; exit 0; }
  "${CLIENT[@]}" -e "DROP DATABASE $COPY"
  echo "Borrada $COPY."
  exit 0
  ;;
undo-triggers)
  echo "Triggers trg_* en $PROD: $(q "SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = '$PROD' AND TRIGGER_NAME IN ($TRIGGERS)")"
  $APPLY || { echo "Haría: DROP TRIGGER de los 10. Las columnas y tablas se quedan: no estorban al API 1."; exit 0; }
  for name in $(tr -d "'" <<<"$TRIGGERS" | tr ',' ' '); do w "$PROD" <<<"DROP TRIGGER IF EXISTS $name;"; done
  echo "Quedan: $(q "SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = '$PROD' AND TRIGGER_NAME IN ($TRIGGERS)")"
  exit 0
  ;;
*)
  sed -n '2,19p' "$0"
  exit 1
  ;;
esac

# Desde aquí se escribe en $DB. Un corte de la conexión no debe dejarlo a medias.
trap '' HUP
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
columns_of "$DB" >"$WORK/columns"
[ "$(wc -l <"$WORK/columns" | tr -d ' ')" = 9 ] || stop "no se leyeron las columnas de las 9 tablas."
fingerprint "$DB" "$WORK/columns" >"$WORK/before"
start=$(seconds)
migrate "$DB"
echo "Las ${#ORDER[@]} migraciones en $DB: $(($(seconds) - start)) s."
verify "$DB" "$WORK"
if [ "$DB" = "$COPY" ]; then
  like_api1
  cp "$HERE/migrations.sha256" "$MARK"
  echo "Ensayo anotado en $MARK."
fi
echo "LISTO: $DB."
