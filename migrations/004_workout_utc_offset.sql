-- Migración 004: la zona horaria de los trabajos (decisión de Luis del 8-Dic, doc 01; docs/api_v2/04-TRABAJOS.md, sección 7.5).
-- Solo agrega una columna que acepta vacío: nada se borra, se renombra ni se rellena. Los trabajos viejos quedan en NULL y se
-- muestran como hoy, con la hora del lugar. La puede aplicar el usuario de la copia; no lleva triggers.
-- Orden: scripts/check-004.mjs dry-run → scripts/test-db.mjs migrate migrations/004_workout_utc_offset.sql → scripts/check-004.mjs verify.
-- En producción, solo con script auditado y el sí de Luis.

-- workout.utcOffset: el desfase con UTC del lugar donde se cronometró, en minutos (Costa Rica: -360). Lo toma el teléfono al
-- cronometrar y no cambia después. `date` sigue siendo la hora del lugar, como en la 2.3.1 y eAuction 2.0; la hora exacta es
-- `date - utcOffset`. El rango (de -720 a 840, de UTC-12 a UTC+14) lo valida el API; el API actual no conoce la columna y no cambia.
-- ALTER sin tocar filas: no dispara `trg_workout_version` ni mueve `updatedAt`.
ALTER TABLE workout
  ADD COLUMN utcOffset SMALLINT NULL DEFAULT NULL COMMENT 'Desfase UTC del lugar, en minutos (API 2.0)';
