import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { mediaKeys } from '../../shared/mediaFiles.js';

// Los archivos del bucket al borrar una cuenta (02-MAS, 3.8; 360_PROMESAS_LEGALES, sección 3). Se borran los que nombran las filas
// que se van y ninguna fila de las que se quedan. Por dueño, como eAuction, no sirve: un trabajo que otro también tiene se queda
// con el dueño viejo en `createdBy`.
//
// `galleryrating.photo` no entra: son los números del catálogo de la galería (`46.jpg`), no archivos del usuario.

export type AccountFiles = {
  // Lo que se puede borrar.
  keys: string[];
  // Lo que se queda porque otra fila lo nombra.
  shared: string[];
  // Lo que no tiene forma de archivo de usuario: no se toca.
  unknown: string[];
  // ¿Alguna fila que se queda nombra este archivo?
  isNamed(key: string): boolean;
};

// `media` y `profileMedia`: la lista, el texto con la lista dentro (también dos veces) y el formato del panel, `{"media":[…]}`.
function itemsOf(value: unknown): Record<string, unknown>[] {
  let list = value;
  for (let i = 0; i < 2 && typeof list === 'string'; i++) {
    try {
      list = JSON.parse(list);
    } catch {
      return [];
    }
  }
  if (Array.isArray(list)) return list.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null);
  if (typeof list === 'object' && list !== null && 'media' in list) return itemsOf(list.media);
  return [];
}

export function keysOfMedia(value: unknown, origin: string): string[] {
  return itemsOf(value).flatMap((item) => [...mediaKeys(item.filename ?? item.url, origin), ...mediaKeys(item.key, origin)]);
}

// Un archivo que subió una app: en la raíz (2.3.1 y 1.0) o en la carpeta de un usuario (2.5). Los nombres cortos de la raíz, como
// `46.jpg`, son del catálogo.
const APP_FOLDER = /^app\/(qa-v2\/)?[^/]+\/[^/]+\/[^/]+$/;
export function isUserFile(key: string): boolean {
  if (key.includes('..')) return false;
  if (key.includes('/')) return APP_FOLDER.test(key);
  return key.length >= 12 && /\.[a-z0-9]{2,5}$/i.test(key);
}

// El nombre sin carpetas. Con él se compara: es la comparación que menos borra.
const nameOf = (key: string) => key.slice(key.lastIndexOf('/') + 1);

// Todo lo que parece un nombre de archivo en un texto, esté como esté escrito.
export function namesIn(text: unknown): string[] {
  return typeof text === 'string' ? (text.match(/[^\s"'\\,;|/<>[\]{}?#]+\.[a-z0-9]{2,5}(?![^\s"'\\,;|/<>[\]{}?#])/gi) ?? []) : [];
}

export function planFiles(candidates: string[], remaining: Set<string>): AccountFiles {
  const isNamed = (key: string) => remaining.has(nameOf(key));
  const files: AccountFiles = { keys: [], shared: [], unknown: [], isNamed };
  for (const key of new Set(candidates)) {
    if (!isUserFile(key)) files.unknown.push(key);
    else if (isNamed(key)) files.shared.push(key);
    else files.keys.push(key);
  }
  return files;
}

// Las copias de lo que ya borró (`sync_tombstone.payload`) y también lo nombran.
export async function ownCopies(connection: PoolConnection, idUser: string): Promise<string[]> {
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT id FROM sync_tombstone
      WHERE payload IS NOT NULL
        AND ((entity IN ('workout', 'horse') AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.createdBy')) = ?) OR (entity = 'userhorse' AND idUser = ?))`,
    [idUser, idUser],
  );
  return rows.map((row) => String(row.id));
}

// Antes de borrar: los archivos que nombran las filas que se van.
export async function doomedKeys(
  connection: PoolConnection,
  origin: string,
  rows: { idUser: string; workouts: string[]; horses: string[]; copies: string[] },
): Promise<string[]> {
  const { idUser, workouts, horses, copies } = rows;
  const keys: string[] = [];
  const read = async (sql: string, values: unknown[], keysOf: (value: unknown) => string[]) => {
    const [found] = await connection.query<RowDataPacket[]>(sql, values);
    for (const row of found) keys.push(...keysOf(row.value));
  };
  const media = (value: unknown) => keysOfMedia(value, origin);
  const name = (value: unknown) => mediaKeys(value, origin);

  await read('SELECT profileMedia AS value FROM user WHERE id = ?', [idUser], media);
  await read('SELECT media AS value FROM workoutstream WHERE createdBy = ?', [idUser], media);
  await read('SELECT surfaceUrl AS value FROM shareworkout WHERE idUser = ?', [idUser], name);
  await read('SELECT f.`key` AS value FROM livefile f JOIN live l ON l.id = f.idLive WHERE l.createdBy = ?', [idUser], name);
  if (workouts.length > 0) {
    await read('SELECT media AS value FROM workout WHERE id IN (?)', [workouts], media);
    await read('SELECT surfaceUrl AS value FROM shareworkout WHERE idWorkout IN (?)', [workouts], name);
  }
  if (horses.length > 0) await read('SELECT media AS value FROM horse WHERE id IN (?)', [horses], media);
  if (copies.length > 0) await read("SELECT JSON_EXTRACT(payload, '$.media') AS value FROM sync_tombstone WHERE id IN (?)", [copies], media);
  return keys;
}

// Después de borrar: los nombres de todo lo que queda en la base.
export async function remainingNames(connection: PoolConnection): Promise<Set<string>> {
  const names = new Set<string>();
  for (const sql of [
    'SELECT CAST(profileMedia AS CHAR) AS value FROM user WHERE profileMedia IS NOT NULL',
    'SELECT CAST(media AS CHAR) AS value FROM horse WHERE media IS NOT NULL',
    'SELECT CAST(media AS CHAR) AS value FROM workout WHERE media IS NOT NULL',
    'SELECT CAST(media AS CHAR) AS value FROM workoutstream WHERE media IS NOT NULL',
    "SELECT surfaceUrl AS value FROM shareworkout WHERE surfaceUrl <> ''",
    'SELECT `key` AS value FROM livefile',
    "SELECT CAST(JSON_EXTRACT(payload, '$.media') AS CHAR) AS value FROM sync_tombstone WHERE entity IN ('workout', 'horse') AND payload IS NOT NULL",
  ]) {
    const [rows] = await connection.query<RowDataPacket[]>(sql);
    for (const row of rows) for (const name of namesIn(row.value)) names.add(name);
  }
  return names;
}
