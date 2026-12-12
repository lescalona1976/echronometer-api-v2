-- Migración 005b: al desplegar la bandeja, las filas anteriores quedan leídas (doc 01, 11-Dic, abierto 1 aprobado; 08-AVISOS, § 3).
-- Por qué: la 2.3.1 manda «leída» al revés (isNew: 0) y el API 1 nunca dejó una fila en status = 1: en producción, las 269 filas
-- están sin leer, la más nueva del 4-jun-2026. Sin esto, al estrenar la 2.5 alguien vería hasta 84 avisos «nuevos» de hace meses.
-- Solo cambia `status` de 0 a 1 en filas de antes del corte. No toca `lastAccessDate` (ON UPDATE): se fija a su propio valor.
-- El corte se pone al aplicarla: la hora del servidor (Nueva York) en que se despliega. En echronometer_test se ensaya con la hora
-- del ensayo. Ensayo y verificación: scripts/check-005.mjs read-dry-run | read-verify.
UPDATE notification
   SET status = 1, lastAccessDate = lastAccessDate
 WHERE status = 0 AND registerDate < '2026-12-11 22:00:00';
