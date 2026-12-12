-- Migración 006: la transmisión en vivo (docs/api_v2/09-EN_VIVO.md, § 3; doc 01, 12-Dic, «En vivo»).
-- Solo agrega: cuatro tablas nuevas. No toca ninguna tabla que exista, tampoco las de la 2.3.1 (`workoutstream`,
-- `workouttimestream`), que siguen igual para el API 1.
-- Las llaves foráneas borran en cascada: al borrar un caballo o una cuenta se van sus filas, también si borra el API 1, que no
-- conoce estas tablas. Los archivos de Spaces no se borran aquí.
-- Orden: scripts/check-006.mjs dry-run → scripts/test-db.mjs migrate migrations/006_live.sql → scripts/check-006.mjs verify.
-- En producción, solo con script auditado y el sí de Luis.

-- La transmisión: la última foto completa que mandó el teléfono que cronometra.
CREATE TABLE live (
  id VARCHAR(36) NOT NULL COMMENT 'Lo genera el teléfono',
  createdBy VARCHAR(36) NOT NULL COMMENT 'Quien cronometra y transmite',
  seq BIGINT UNSIGNED NOT NULL COMMENT 'El número de la foto: siempre crece; una más vieja no pisa a una más nueva',
  phase ENUM('ready', 'running', 'stopped') NOT NULL DEFAULT 'ready',
  distance VARCHAR(255) NOT NULL DEFAULT '' COMMENT 'La salida, con los valores de workout.distance',
  surface VARCHAR(255) NOT NULL DEFAULT '',
  customColor VARCHAR(255) NOT NULL DEFAULT '',
  elapsedMs INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'El reloj del teléfono al mandar la foto',
  laps JSON NOT NULL COMMENT 'Los acumulados, en milisegundos',
  weatherData JSON NULL,
  comments VARCHAR(999) NOT NULL DEFAULT '',
  isVisibleComments INT NOT NULL DEFAULT 0,
  registerDate DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  receivedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) COMMENT 'Cuándo llegó la última foto: de aquí sale el reloj de quien mira y la falta de señal',
  endedAt DATETIME(3) NULL DEFAULT NULL,
  endReason ENUM('saved', 'stopped', 'discarded') NULL DEFAULT NULL,
  PRIMARY KEY (id),
  KEY idx_live_open (endedAt, receivedAt),
  KEY idx_live_user (createdBy),
  CONSTRAINT fk_live_user FOREIGN KEY (createdBy) REFERENCES user (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='Transmisiones en vivo de la 2.5 (API 2.0)';

-- Los caballos de la transmisión, con el agendado que ejecutan y el trabajo en que quedaron.
CREATE TABLE livehorse (
  idLive VARCHAR(36) NOT NULL,
  idHorse VARCHAR(36) NOT NULL,
  position TINYINT UNSIGNED NOT NULL DEFAULT 0,
  idScheduled VARCHAR(36) NULL DEFAULT NULL,
  idWorkout VARCHAR(36) NULL DEFAULT NULL COMMENT 'Se llena al cerrar; el trabajo puede llegar después',
  PRIMARY KEY (idLive, idHorse),
  KEY idx_livehorse_horse (idHorse),
  CONSTRAINT fk_livehorse_live FOREIGN KEY (idLive) REFERENCES live (id) ON DELETE CASCADE,
  CONSTRAINT fk_livehorse_horse FOREIGN KEY (idHorse) REFERENCES horse (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- A quién se le avisó y quién mira: una fila por persona.
CREATE TABLE liveviewer (
  idLive VARCHAR(36) NOT NULL,
  idUser VARCHAR(36) NOT NULL,
  notifiedAt DATETIME(3) NULL DEFAULT NULL,
  firstSeenAt DATETIME(3) NULL DEFAULT NULL,
  lastSeenAt DATETIME(3) NULL DEFAULT NULL,
  PRIMARY KEY (idLive, idUser),
  KEY idx_liveviewer_user (idUser),
  CONSTRAINT fk_liveviewer_live FOREIGN KEY (idLive) REFERENCES live (id) ON DELETE CASCADE,
  CONSTRAINT fk_liveviewer_user FOREIGN KEY (idUser) REFERENCES user (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Las fotos y las notas de voz que llegan mientras se transmite. Una tabla y no un JSON: dos que terminan a la vez no se pisan.
CREATE TABLE livefile (
  `key` VARCHAR(255) NOT NULL COMMENT 'La clave en Spaces',
  idLive VARCHAR(36) NOT NULL,
  type VARCHAR(100) NOT NULL,
  uploadedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`key`),
  KEY idx_livefile_live (idLive, uploadedAt),
  CONSTRAINT fk_livefile_live FOREIGN KEY (idLive) REFERENCES live (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
