-- Migración 003: tramo de Trabajos (docs/api_v2/04-TRABAJOS.md, sección 7.1; 360 de Trabajos, § 5, 11 y 23). Solo agrega:
-- columnas, índices y una tabla. Nada se borra, se renombra ni se rellena.
-- La puede aplicar el usuario de la copia. Los triggers van aparte (003b), porque con el binlog encendido necesitan root.
-- Orden: scripts/check-003.mjs dry-run → scripts/test-db.mjs migrate migrations/003_workouts.sql → scripts/check-003.mjs verify.
-- En producción, solo con script auditado y el sí de Luis.
-- Los lapsos (`workouttime`) no cambian: el API 2.0 los lee y los normaliza al entregarlos, como eAuction 2.0 (sección 7.4).

-- 1. workout: la hora del último cambio (el cursor de /sync/changes) y la versión (los conflictos entre aparatos), como horse
-- en la 002. Las llena la base; el API actual no las conoce y no cambia. El índice por creador sirve a los trabajos sin caballo.
ALTER TABLE workout
  ADD COLUMN updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3) COMMENT 'Ultimo cambio (API 2.0, cursor)',
  ADD COLUMN version INT NOT NULL DEFAULT 1 COMMENT 'Version para conflictos (API 2.0)',
  ADD KEY idx_workout_updated (updatedAt, id),
  ADD KEY idx_workout_creator_updated (createdBy, updatedAt, id);

-- 2. userhorseworkout: la hora del último cambio de mis marcas (favorito y «Nuevo»), y el índice para leerlas por usuario y
-- trabajo. Sin regla única: hay 195 filas repetidas de (idUser, idWorkout); el API 2.0 escribe en todas y lee la más reciente.
ALTER TABLE userhorseworkout
  ADD COLUMN updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3) COMMENT 'Ultimo cambio (API 2.0, cursor)',
  ADD KEY idx_uhw_user_workout (idUser, idWorkout);

-- 3. shareworkout: los enlaces del API 2.0 (solo la huella del código) y el índice para reutilizar el de la misma combinación.
-- Las filas del API actual quedan en NULL: son los enlaces viejos, que siguen sirviendo. No vencen, como en la 2.3.1.
ALTER TABLE shareworkout
  ADD COLUMN tokenHash CHAR(64) NULL DEFAULT NULL COMMENT 'Huella SHA-256 del codigo del enlace (API 2.0)',
  ADD COLUMN updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3) COMMENT 'Ultimo cambio',
  ADD UNIQUE KEY uk_shareworkout_token (tokenHash),
  ADD KEY idx_shareworkout_reuse (idWorkout, idUser);

-- 4. Los comentarios de quienes no crearon el trabajo (decisión N2 de Luis, 8-Dic): uno por persona, visible o privado. El del
-- creador sigue en workout.comments, que la 2.3.1 lee. Se borran en cascada con el trabajo y con la cuenta.
CREATE TABLE workoutcomment (
  id varchar(36) NOT NULL,
  idWorkout varchar(36) NOT NULL,
  idUser varchar(36) NOT NULL,
  comments varchar(999) NOT NULL DEFAULT '',
  isVisibleComments tinyint NOT NULL DEFAULT 0,
  registerDate datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updatedAt datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uk_workoutcomment_workout_user (idWorkout, idUser),
  KEY idx_workoutcomment_updated (updatedAt, id),
  KEY idx_workoutcomment_user (idUser),
  CONSTRAINT fk_workoutcomment_workout FOREIGN KEY (idWorkout) REFERENCES workout (id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_workoutcomment_user FOREIGN KEY (idUser) REFERENCES user (id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='Comentario de cada persona en un trabajo (API 2.0)';
