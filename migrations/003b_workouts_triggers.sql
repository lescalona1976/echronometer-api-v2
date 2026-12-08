-- Migración 003b: los triggers del tramo de Trabajos (docs/api_v2/04-TRABAJOS.md, sección 7.2). Van después de la 003.
-- Necesitan root, como la 002b: la base tiene el binlog encendido y el usuario de la copia no tiene SUPER. Se aplican con el
-- método de la 002b (~/.my.cnf del droplet por SSH, script auditado). Cada trigger es una sola sentencia (sin BEGIN…END).
-- Sin ellos, el API 2.0 funciona igual (sube la versión y anota sus propias bajas), pero no ve lo que hacen el API actual, el
-- panel y la 2.3.1.
-- Ninguno se dispara en una baja de lapso: el API actual borra lapsos con `WHERE idWorkout IN (SELECT id FROM workout …)`
-- (horse.controller.js:739, migration.controller.js:365), y un trigger que tocara `workout` ahí daría el error 1442.

-- La versión sube en cada cambio, venga de donde venga: así la 2.5 recibe 409 en lugar de pisar un cambio de la 2.3.1.
CREATE TRIGGER trg_workout_version BEFORE UPDATE ON workout
FOR EACH ROW SET NEW.version = OLD.version + 1;

-- Un lapso nuevo o cambiado mueve la hora del trabajo, para que /sync/changes lo vuelva a entregar con sus lapsos. La 2.3.1
-- manda los lapsos en llamadas aparte (POST /:id/times), a veces mucho después del trabajo.
CREATE TRIGGER trg_workouttime_touch_insert AFTER INSERT ON workouttime
FOR EACH ROW UPDATE workout SET updatedAt = CURRENT_TIMESTAMP(3) WHERE id = NEW.idWorkout;

CREATE TRIGGER trg_workouttime_touch_update AFTER UPDATE ON workouttime
FOR EACH ROW UPDATE workout SET updatedAt = CURRENT_TIMESTAMP(3) WHERE id = NEW.idWorkout;

-- La baja de un trabajo: una fila con su copia (y la de sus lapsos, que la cascada borra después) y una por cada usuario que lo
-- veía: los del caballo y el creador. BEFORE, para leer los lapsos y los accesos antes de que se borren.
CREATE TRIGGER trg_workout_tombstone BEFORE DELETE ON workout
FOR EACH ROW INSERT INTO sync_tombstone (entity, entityId, idUser, idHorse, payload)
SELECT 'workout', OLD.id, NULL, NULLIF(OLD.idHorse, ''),
       JSON_OBJECT('id', OLD.id, 'idHorse', OLD.idHorse, 'date', OLD.date, 'trainer', OLD.trainer, 'jockey', OLD.jockey,
                   'racecourse', OLD.racecourse, 'surface', OLD.surface, 'distance', OLD.distance,
                   'workoutType', OLD.workoutType, 'workoutTime', OLD.workoutTime, 'speed', OLD.speed,
                   'trackCondition', OLD.trackCondition, 'weatherData', OLD.weatherData, 'media', OLD.media,
                   'customColor', OLD.customColor, 'isCalendar', OLD.isCalendar, 'comments', OLD.comments,
                   'isVisibleComments', OLD.isVisibleComments, 'status', OLD.status, 'registerDate', OLD.registerDate,
                   'createdBy', OLD.createdBy, 'updatedBy', OLD.updatedBy, 'sessionId', OLD.sessionId,
                   'actualDistanceFurlongs', OLD.actualDistanceFurlongs,
                   'laps', (SELECT JSON_ARRAYAGG(JSON_OBJECT('id', t.id, 'lap', t.lap, 'time', t.time, 'total', t.total))
                              FROM workouttime t WHERE t.idWorkout = OLD.id))
UNION ALL
SELECT 'workout', OLD.id, viewers.idUser, NULLIF(OLD.idHorse, ''), NULL
  FROM (SELECT uh.idUser FROM userhorse uh WHERE uh.idHorse = OLD.idHorse AND OLD.idHorse <> ''
        UNION
        SELECT OLD.createdBy) viewers
 WHERE viewers.idUser IS NOT NULL;

-- Un trabajo que cambia de caballo (la 2.3.1 lo permite con POST /:id/horse y con el PUT): los usuarios del caballo anterior
-- que no tienen el nuevo dejan de verlo.
CREATE TRIGGER trg_workout_horse_change AFTER UPDATE ON workout
FOR EACH ROW INSERT INTO sync_tombstone (entity, entityId, idUser, idHorse, payload)
SELECT 'workout', OLD.id, uh.idUser, OLD.idHorse, NULL
  FROM userhorse uh
 WHERE NOT (NEW.idHorse <=> OLD.idHorse)
   AND OLD.idHorse <> ''
   AND uh.idHorse = OLD.idHorse
   AND NOT EXISTS (SELECT 1 FROM userhorse n WHERE n.idHorse = NEW.idHorse AND n.idUser = uh.idUser);
