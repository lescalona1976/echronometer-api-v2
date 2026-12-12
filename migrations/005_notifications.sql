-- Migración 005: la bandeja de avisos (docs/api_v2/08-AVISOS.md, § 3; doc 01, 11-Dic, «La bandeja "Notificaciones"»).
-- Solo agrega: una columna que acepta vacío y dos índices. Nada se borra, se renombra ni se rellena. El API 1 y la 2.3.1 leen
-- `notification` con columnas explícitas y no la ven; el panel PHP inserta con columnas explícitas. La tabla no tiene triggers.
-- Orden: scripts/check-005.mjs dry-run → scripts/test-db.mjs migrate migrations/005_notifications.sql → scripts/check-005.mjs verify.
-- En producción, solo con script auditado y el sí de Luis.

-- notification.archivedAt: la hora en que se archivó en la 2.5; NULL = activa. Archivar de nuevo conserva la primera hora.
-- Los índices: la lista por usuario y fecha, y buscar un aviso por su llave pública (`idNotification`) dentro del usuario.
ALTER TABLE notification
  ADD COLUMN archivedAt DATETIME NULL DEFAULT NULL COMMENT 'Archivada en la bandeja de la 2.5 (API 2.0); NULL = activa',
  ADD INDEX idx_notification_user_date (idUser, registerDate),
  ADD INDEX idx_notification_user_key (idUser, idNotification);
