-- Migración 002b: los triggers del tramo de Caballos (docs/api_v2/03-CABALLOS.md, sección 7.2). Van después de la 002.
-- Necesitan root: la base tiene el binlog encendido (log_bin_trust_function_creators = 0) y el usuario de la copia no tiene
-- SUPER. Los ejecuta Luis. Cada trigger es una sola sentencia (sin BEGIN…END), para que se puedan aplicar uno por uno.
-- Sin ellos, el API 2.0 funciona igual (sube la versión, pone las fechas y anota sus propias bajas), pero no ve lo que hacen el
-- API actual, el panel y la 2.3.1.

-- La versión sube en cada cambio, venga de donde venga: así la 2.5 recibe 409 en lugar de pisar un cambio de la 2.3.1.
CREATE TRIGGER trg_horse_version BEFORE UPDATE ON horse
FOR EACH ROW SET NEW.version = OLD.version + 1;

-- Lo mismo en el acceso, y la fecha del cambio de nivel («Bloqueado desde»).
CREATE TRIGGER trg_userhorse_version BEFORE UPDATE ON userhorse
FOR EACH ROW SET NEW.version = OLD.version + 1,
  NEW.accessChangedAt = IF(NEW.accessType <=> OLD.accessType, NEW.accessChangedAt, CURRENT_TIMESTAMP);

-- El primer acceso, para las altas del API actual, que no conoce la columna.
CREATE TRIGGER trg_userhorse_first_access BEFORE INSERT ON userhorse
FOR EACH ROW SET NEW.firstAccessAt = COALESCE(NEW.firstAccessAt, NEW.registerDate, CURRENT_TIMESTAMP);

-- La baja de un acceso, con su copia.
CREATE TRIGGER trg_userhorse_tombstone AFTER DELETE ON userhorse
FOR EACH ROW INSERT INTO sync_tombstone (entity, entityId, idUser, idHorse, payload)
VALUES ('userhorse', OLD.id, OLD.idUser, OLD.idHorse,
  JSON_OBJECT('id', OLD.id, 'idUser', OLD.idUser, 'idHorse', OLD.idHorse, 'accessType', OLD.accessType, 'isNew', OLD.isNew,
              'isFavorite', OLD.isFavorite, 'registerDate', OLD.registerDate, 'createdBy', OLD.createdBy,
              'firstAccessAt', OLD.firstAccessAt));

-- La baja de un caballo: una fila con su copia y una por cada usuario que lo tenía. BEFORE, para ver los accesos antes de que
-- la cascada los borre (MySQL no dispara triggers en las cascadas).
CREATE TRIGGER trg_horse_tombstone BEFORE DELETE ON horse
FOR EACH ROW INSERT INTO sync_tombstone (entity, entityId, idUser, idHorse, payload)
SELECT 'horse', OLD.id, NULL, OLD.id,
       JSON_OBJECT('id', OLD.id, 'name', OLD.name, 'registrationNumber', OLD.registrationNumber, 'gender', OLD.gender,
                   'color', OLD.color, 'breed', OLD.breed, 'sire', OLD.sire, 'dame', OLD.dame, 'dob', OLD.dob,
                   'weight', OLD.weight, 'height', OLD.height, 'media', OLD.media, 'status', OLD.status,
                   'registerDate', OLD.registerDate, 'createdBy', OLD.createdBy, 'updatedBy', OLD.updatedBy)
UNION ALL
SELECT 'horse', OLD.id, uh.idUser, OLD.id, NULL FROM userhorse uh WHERE uh.idHorse = OLD.id;
