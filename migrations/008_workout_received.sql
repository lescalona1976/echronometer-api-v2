-- Migración 008: recibir un trabajo en la app (04-TRABAJOS, 4.7b; 360_ENLACE_TRABAJO_20261214.md en los docs de la app).
-- Una fila por persona y enlace: quien abrió el enlace de un trabajo en la app y lo agregó a su cuenta. No toca ninguna tabla
-- existente ni la usa el API 1. El favorito de lo recibido vive aquí y no en `userhorseworkout`, que decide qué trabajos se conservan
-- al borrar una cuenta. La misma colación que `shareworkout`, para unirlas sin conversiones.
-- Para volver atrás: DROP TABLE workout_received (solo si el API 2.0 ya no la usa: lo de recibir dejaría de funcionar).
CREATE TABLE IF NOT EXISTS workout_received (
  idUser VARCHAR(36) NOT NULL COMMENT 'Quien lo recibió',
  idShare VARCHAR(36) NOT NULL COMMENT 'La fila de shareworkout: el enlace por el que llegó',
  idWorkout VARCHAR(36) NOT NULL COMMENT 'El trabajo',
  isFavorite TINYINT NOT NULL DEFAULT 0 COMMENT 'Su favorito en lo recibido',
  createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT 'Cuándo lo agregó',
  updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3) COMMENT 'Último cambio',
  PRIMARY KEY (idUser, idShare),
  KEY idx_received_workout (idWorkout),
  KEY idx_received_user_workout (idUser, idWorkout)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='Trabajos recibidos por enlace (API 2.0)';
