-- Migración 007: la baja de un trabajo que el panel desactiva (360_BAJA_TRABAJO_PANEL_20261214.md en los docs de la app).
-- El panel no borra la fila: pone `status = 0` (src/management/workout.php). /sync/changes deja de entregarla, pero sin una baja el
-- teléfono que ya la tenía la sigue mostrando. Con esto la reciben los mismos que en un borrado: los del caballo y el creador.
-- Necesita root, como la 002b y la 003b. Es una sola sentencia (sin BEGIN…END) y no escribe en `workout` ni en `workouttime`.
-- Sin copia JSON: la fila sigue en la base. Si vuelve a `status = 1`, su `updatedAt` la entrega otra vez, después de la baja.
-- Para volver atrás: DROP TRIGGER trg_workout_status_off.
CREATE TRIGGER trg_workout_status_off AFTER UPDATE ON workout
FOR EACH ROW INSERT INTO sync_tombstone (entity, entityId, idUser, idHorse, payload)
SELECT 'workout', OLD.id, viewers.idUser, NULLIF(OLD.idHorse, ''), NULL
  FROM (SELECT uh.idUser FROM userhorse uh WHERE uh.idHorse = OLD.idHorse AND OLD.idHorse <> ''
        UNION
        SELECT OLD.createdBy) viewers
 WHERE OLD.status = 1
   AND NOT (NEW.status <=> 1)
   AND viewers.idUser <> '';
