-- Migración 002c y 003c: `updatedAt` de lo que ya existía (13-Dic-2026; importación de la 2.3.1, 360_DATOS_231 § 8).
-- La 002 y la 003 agregan `updatedAt` con DEFAULT CURRENT_TIMESTAMP: las filas viejas quedan con la hora del despliegue, como si
-- todas hubieran cambiado ese día. La app, al importar un cambio que la 2.3.1 no subió, creería que otro lo cambió después y lo
-- descartaría. `lastAccessDate` guarda el último cambio de verdad (ON UPDATE CURRENT_TIMESTAMP desde siempre): se copia una vez.
-- Orden en producción: 002 → 003 → ESTA → 002b y 003b (los triggers). Antes de los triggers, para no subir `version`.
-- `lastAccessDate` se escribe con su propio valor: si no se nombra, la base le pondría la hora de ahora.
-- No se aplica en echronometer_test, que ya tiene los triggers y teléfonos sincronizados.
UPDATE horse   SET updatedAt = lastAccessDate, lastAccessDate = lastAccessDate WHERE lastAccessDate < updatedAt;
UPDATE workout SET updatedAt = lastAccessDate, lastAccessDate = lastAccessDate WHERE lastAccessDate < updatedAt;
