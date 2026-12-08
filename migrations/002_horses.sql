-- Migración 002: tramo de Caballos y base de la sincronización (docs/api_v2/03-CABALLOS.md, sección 7.1; 360 de Caballos,
-- § 5.8; aprobado por Luis el 8-Dic-2026). Solo agrega: columnas, índices y una tabla. Nada se borra ni se renombra.
-- La puede aplicar el usuario de la copia. Los triggers van aparte (002b), porque con el binlog encendido necesitan root.
-- Orden: scripts/check-002.mjs dry-run → scripts/test-db.mjs migrate migrations/002_horses.sql → scripts/check-002.mjs verify.
-- En producción, solo con script auditado y el sí de Luis.

-- 1. horse: la hora del último cambio (el cursor de /sync/changes) y la versión (los conflictos entre aparatos). Las llena la
-- base; el API actual no las conoce y no cambia.
ALTER TABLE horse
  ADD COLUMN updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3) COMMENT 'Ultimo cambio (API 2.0, cursor)',
  ADD COLUMN version INT NOT NULL DEFAULT 1 COMMENT 'Version para conflictos (API 2.0)',
  ADD KEY idx_horse_updated (updatedAt, id);

-- 2 y 4. userhorse: lo mismo, más la fecha estable del primer acceso (el corte del Guest; registerDate tiene ON UPDATE y el API
-- actual la pisa) y la del último cambio de nivel («Bloqueado desde»). Índice para la consulta de cambios de un usuario.
ALTER TABLE userhorse
  ADD COLUMN updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3) COMMENT 'Ultimo cambio (API 2.0, cursor)',
  ADD COLUMN version INT NOT NULL DEFAULT 1 COMMENT 'Version para conflictos (API 2.0)',
  ADD COLUMN firstAccessAt DATETIME NULL DEFAULT NULL COMMENT 'Primer acceso; no cambia (corte de trabajos del Guest)',
  ADD COLUMN accessChangedAt DATETIME NULL DEFAULT NULL COMMENT 'Ultimo cambio de accessType (Bloqueado desde)',
  ADD KEY idx_userhorse_user_updated (idUser, updatedAt, id);

-- 3. Un acceso por usuario y caballo (doc 06, § 3). El 8-Dic había 0 duplicados; check-002 dry-run lo vuelve a contar.
ALTER TABLE userhorse
  ADD UNIQUE KEY uk_userhorse_user_horse (idUser, idHorse);

-- 5. sharehorse: los enlaces del API 2.0 (solo la huella del código y su vencimiento). Las filas del API actual quedan en NULL:
-- son los enlaces viejos, que siguen sirviendo.
ALTER TABLE sharehorse
  ADD COLUMN tokenHash CHAR(64) NULL DEFAULT NULL COMMENT 'Huella SHA-256 del codigo del enlace (API 2.0)',
  ADD COLUMN expiresAt DATETIME NULL DEFAULT NULL COMMENT 'Vencimiento del enlace (API 2.0, 72 h)',
  ADD COLUMN updatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3) COMMENT 'Ultimo cambio',
  ADD UNIQUE KEY uk_sharehorse_token (tokenHash);

-- 6. Las bajas, para que los aparatos de la 2.5 se enteren (doc 06, § 8). Sin llaves: la cuenta o el caballo ya no existen.
-- `payload` guarda la copia de la fila borrada, para poder recuperar algo borrado por error.
CREATE TABLE sync_tombstone (
  id bigint NOT NULL AUTO_INCREMENT,
  entity varchar(32) NOT NULL,
  entityId varchar(36) NOT NULL,
  idUser varchar(36) DEFAULT NULL,
  idHorse varchar(36) DEFAULT NULL,
  deletedAt datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  payload json DEFAULT NULL,
  PRIMARY KEY (id),
  KEY idx_tombstone_user (idUser, deletedAt, id),
  KEY idx_tombstone_entity (entity, entityId)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='Bajas para la sincronizacion de la 2.5 (API 2.0)';

-- 7. Relleno de las fechas con la mejor que existe. `registerDate = registerDate` evita que su ON UPDATE la pise.
UPDATE userhorse
   SET firstAccessAt = registerDate,
       accessChangedAt = IF(accessType IN ('Blocked', 'Suspended'), registerDate, NULL),
       registerDate = registerDate
 WHERE firstAccessAt IS NULL;
