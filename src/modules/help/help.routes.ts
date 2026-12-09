import { Router } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import type { Db } from '../../core/db.js';

// La ayuda «?» de cada pantalla (06-AYUDA): la tabla `help` de la 2.3.1, pública y sin sesión, como el API 1
// (`GET /api/help/fetchallhelp`). Los videos siguen donde los sirve el API 1; el API dice dónde (`videoBaseUrl`).

export type HelpItem = {
  id: number;
  position: number;
  titleEs: string;
  titleEn: string;
  descriptionEs: string;
  descriptionEn: string;
  fileEs: string;
  fileEn: string;
};

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

// En orden de posición; sin las filas que no tienen archivo y sin las que repiten la pareja de archivos de una anterior
// (la fila 12 repite la 11; Luis, 9-Dic: no se toca en producción mientras la 2.3.1 esté en las tiendas). La fila `id 0`
// sí sale: la 2.3.1 la perdía por exigir `id > 0`.
export function helpItems(rows: Record<string, unknown>[]): HelpItem[] {
  const seen = new Set<string>();
  const items: HelpItem[] = [];
  for (const row of rows) {
    const item: HelpItem = {
      id: Number(row.id),
      position: Number(row.position ?? 0),
      titleEs: text(row.titleEs),
      titleEn: text(row.titleEn),
      descriptionEs: text(row.descriptionEs),
      descriptionEn: text(row.descriptionEn),
      fileEs: text(row.fileEs),
      fileEn: text(row.fileEn),
    };
    if (!Number.isInteger(item.id) || (!item.fileEs && !item.fileEn)) continue;
    const files = `${item.fileEs}|${item.fileEn}`;
    if (seen.has(files)) continue;
    seen.add(files);
    items.push(item);
  }
  return items;
}

export function helpRoutes(db: Db, videoBaseUrl: string): Router {
  const router = Router();
  router.get('/', async (_req, res) => {
    const [rows] = await db.query<RowDataPacket[]>(
      `SELECT id, position, titleEs, titleEn, descriptionEs, descriptionEn, fileEs, fileEn
         FROM help ORDER BY position ASC, id ASC`,
    );
    // Contenido público que cambia muy poco; la app además guarda la última lista para abrirla sin red.
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ videoBaseUrl, help: helpItems(rows) });
  });
  return router;
}
