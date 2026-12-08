-- Migración 001: tramo de acceso (docs/api_v2/01-ACCESO.md, sección 5, aprobado por Luis el 7-Dic-2026).
-- Aditiva: no cambia ni borra nada de lo que usan la 2.3.1, el API actual ni el panel.
-- Se aplica primero en echronometer_test (scripts/test-db.mjs migrate). En producción, solo con script auditado y el sí de Luis.
--
-- Las tablas de eAuction se copian de su SHOW CREATE TABLE (leído el 7-Dic-2026), con una diferencia a propósito:
-- aquí todas las que cuelgan de un usuario llevan llave hacia `user` (id) en cascada. El API actual borra cuentas en
-- físico (DELETE /api/user/me) y no conoce estas tablas: sin la llave quedarían filas huérfanas de cuentas borradas.

CREATE TABLE device_limit_config (
  configKey varchar(40) NOT NULL,
  configValue varchar(40) NOT NULL,
  notes varchar(255) DEFAULT NULL,
  updatedAt datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (configKey)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='Interruptor y parametros del limite de dispositivos por cuenta';

-- Una cuenta, un teléfono (decisión del 7-Dic), y bloqueando desde el primer día (decisión del 7-Dic, punto 3).
INSERT INTO device_limit_config (configKey, configValue, notes) VALUES
  ('enforcement_mode', 'enforce', 'off, report o enforce. Luis, 7-Dic-2026: enforce desde el primer dia'),
  ('default_max_devices', '1', 'Una cuenta, un telefono (Luis, 7-Dic-2026)');

CREATE TABLE user_device_limit (
  idUser varchar(36) NOT NULL,
  maxDevices int NOT NULL,
  notes varchar(255) DEFAULT NULL,
  updatedAt datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (idUser),
  CONSTRAINT fk_device_limit_user FOREIGN KEY (idUser) REFERENCES user (id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='Excepciones al limite de dispositivos. Sin fila = rige default_max_devices';

CREATE TABLE user_session (
  id varchar(36) NOT NULL,
  idUser varchar(36) NOT NULL,
  deviceId varchar(64) NOT NULL,
  platform varchar(16) NOT NULL DEFAULT 'Unknown',
  deviceBrand varchar(64) DEFAULT NULL,
  deviceModel varchar(64) DEFAULT NULL,
  appVersion varchar(32) DEFAULT NULL,
  osVersion varchar(64) DEFAULT NULL,
  userAgent varchar(255) DEFAULT NULL,
  ipAddress varchar(45) DEFAULT NULL,
  city varchar(50) DEFAULT NULL,
  country varchar(50) DEFAULT NULL,
  fcmToken varchar(255) DEFAULT NULL,
  createdAt datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  lastSeenAt datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_user_device (idUser, deviceId),
  KEY idx_user_lastseen (idUser, lastSeenAt),
  CONSTRAINT fk_session_user FOREIGN KEY (idUser) REFERENCES user (id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='Ranuras de dispositivo por cuenta: una fila por cuenta y aparato';

CREATE TABLE user_device_block_log (
  id bigint NOT NULL AUTO_INCREMENT,
  idUser varchar(36) NOT NULL,
  deviceId varchar(64) NOT NULL,
  platform varchar(16) DEFAULT NULL,
  osVersion varchar(64) DEFAULT NULL,
  ipAddress varchar(45) DEFAULT NULL,
  activeSlots int NOT NULL,
  maxAllowed int NOT NULL,
  mode varchar(10) NOT NULL,
  createdAt datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_user_fecha (idUser, createdAt),
  CONSTRAINT fk_block_log_user FOREIGN KEY (idUser) REFERENCES user (id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='Logins que superaron el limite: anotados en report, rechazados en enforce';

-- Solo se guarda la huella del token. Una copia de la base no permite abrir ninguna sesión.
CREATE TABLE user_refresh_token (
  id varchar(36) NOT NULL,
  idUser varchar(36) NOT NULL,
  deviceId varchar(64) NOT NULL,
  familyId varchar(36) NOT NULL,
  tokenHash char(64) NOT NULL,
  expiresAt datetime NOT NULL,
  usedAt datetime DEFAULT NULL,
  revokedAt datetime DEFAULT NULL,
  createdAt datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_refresh_hash (tokenHash),
  KEY idx_refresh_user_device (idUser, deviceId),
  KEY idx_refresh_family (familyId),
  KEY idx_refresh_expires (expiresAt),
  CONSTRAINT fk_refresh_user FOREIGN KEY (idUser) REFERENCES user (id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- La clave temporal no sustituye a la real: convive con ella hasta que se usa. `password_resets` (0 filas, sin uso) no se toca.
CREATE TABLE user_password_reset (
  idUser varchar(36) NOT NULL,
  tempHash varchar(255) NOT NULL,
  expiresAt datetime NOT NULL,
  createdAt datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (idUser),
  KEY idx_expira (expiresAt),
  CONSTRAINT fk_password_reset_user FOREIGN KEY (idUser) REFERENCES user (id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='Clave temporal de reseteo. NO sustituye a la real: convive con ella hasta que se usa';

-- Nueva, sin precedente en eAuction: el código de 6 cifras para verificar el correo (Luis, 7-Dic-2026).
-- `codeHash` es un HMAC con una clave del servidor: un hash simple de 6 cifras se adivina en segundos.
-- Los límites de reenvío viven aquí y no en memoria: el API actual los pierde al reiniciar.
CREATE TABLE email_verification_code (
  idUser varchar(36) NOT NULL,
  codeHash char(64) NOT NULL,
  expiresAt datetime NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  sentCount int NOT NULL DEFAULT 0,
  sentDay date NOT NULL,
  lastSentAt datetime NOT NULL,
  createdAt datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (idUser),
  CONSTRAINT fk_email_code_user FOREIGN KEY (idUser) REFERENCES user (id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='Codigo de 6 cifras para verificar el correo: 15 min, 5 intentos, reenvio 1 cada 2 min y 5 al dia';

CREATE TABLE app_version_policy (
  configKey varchar(50) NOT NULL,
  configValue varchar(100) NOT NULL,
  notes varchar(255) DEFAULT NULL,
  updatedAt datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (configKey)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='Version minima exigida por plataforma';

-- Solo la 2.5 llama al API 2.0, y su primer build es el 250.
INSERT INTO app_version_policy (configKey, configValue, notes) VALUES
  ('mode', 'force', 'off o force'),
  ('min_build_android', '250', 'eWorkout 2.5.0+250'),
  ('min_build_ios', '250', 'eWorkout 2.5.0+250'),
  ('block_unknown_version', '1', 'Sin build reconocible no se entra, como en eAuction');

ALTER TABLE accesslog
  ADD COLUMN deviceId varchar(64) NULL AFTER idUser,
  ADD INDEX idx_accesslog_device (idUser, deviceId);
