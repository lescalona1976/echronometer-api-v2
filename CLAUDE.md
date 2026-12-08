# API 2.0 de eWorkout (Equitime Chronometer)

API en Node.js y TypeScript de eWorkout 2.5. Sigue el patrón de `~/Development/APIs/api_eauction_v2`: sus reglas y
su manera de programar valen aquí tal cual; ante una duda de método, manda su precedente.

- **Reglas del proyecto:** `~/Development/MobileApps/eworkout/v2.5/eworkout/CLAUDE.md` y su `docs/01-DECISIONES.md`.
- **Reglas del API modelo:** `~/Development/APIs/api_eauction_v2/CLAUDE.md`.
- **Para retomar:** `docs/12-ESTADO_Y_CONTINUACION.md`, en el repositorio de la app.
- **API 1 de referencia:** `api_echronometer`. Su fuente de verdad es el droplet; la copia del Mac está atrasada.

## Reglas

1. **Regla de oro: cada endpoint se documenta y se certifica empíricamente antes de implementarse.** Lleva su
   equivalencia con el homólogo de `api_echronometer` y la comparación con cifras, como en eAuction 2.0.
2. **Idioma:** código en inglés; comentarios y documentación en español. Los mensajes del API van en inglés y los
   códigos en inglés y mayúsculas (`UPDATE_REQUIRED`). La app decide por `code`.
3. **Nombres:** cada dato se llama igual en la base, el API y la app. La columna manda: `idUser`, nunca `userId`.
4. **La base `echronometer` solo crece:** cambios aditivos, transparentes para la 2.3.1 y el API 1.
5. **Producción: leer sí, escribir con sí de Luis.** Fuera de producción, el API se niega a usar `echronometer`.
6. **Ninguna credencial** en código, documentos ni commits.
7. **Sin SQL del cliente:** consultas preparadas, sin `multipleStatements`. Esquemas zod con `.strict()`.
8. **Los módulos de dominio llegan tramo a tramo**, después de certificarlos. Hoy solo existe `health`.
9. **`npm run check` limpio** después de cada cambio.

## Montaje

nginx publica `api.echronometer.gelfensteinfarm.com/v2/` y entrega las rutas sin el prefijo, como en eAuction 2.0.
Puerto por defecto 4400 (4100 eAuction 1.0, 4200 `api_echronometer`, 4300 eAuction 2.0).

## Comandos

```bash
source scripts/env.sh   # activa Node 24 en esta terminal
npm run dev             # API local con recarga
npm run check           # lint, tipos, pruebas y compilación
```
