// Las fuentes de /sync/changes (04-TRABAJOS, 4.1). Caballos es la fuente base; cada tramo suma la suya (Trabajos, después
// Calendario). Todas ordenan por (hora de la base, tipo, id) y cortan con el mismo cursor, así que se mezclan sin perder nada.

export type SyncRow = { kind: string; id: string; at: string; atKey: string };
export type SyncCursor = { at: string; kind: string; id: string };

export interface ChangeSource {
  // Hasta `limit` filas después del cursor, en el orden de la base.
  rows(idUser: string, after: SyncCursor | null, limit: number): Promise<SyncRow[]>;
  // Cada fila lista para la respuesta, o null si ya no se puede mostrar (se borró entre consultas: su baja llega después).
  render(idUser: string, rows: SyncRow[]): Promise<Map<SyncRow, Record<string, unknown> | null>>;
}

function compare(a: SyncRow, b: SyncRow): number {
  if (a.atKey !== b.atKey) return a.atKey < b.atKey ? -1 : 1;
  if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
  const x = a.id.toLowerCase();
  const y = b.id.toLowerCase();
  return x === y ? 0 : x < y ? -1 : 1;
}

// Mezcla listas ya ordenadas por la base sin reordenar ninguna: solo elige cuál va primero entre sus cabezas.
export function mergeSorted<T extends SyncRow>(lists: T[][]): T[] {
  const heads = lists.map(() => 0);
  const out: T[] = [];
  for (;;) {
    let best = -1;
    for (let i = 0; i < lists.length; i++) {
      const candidate = lists[i]![heads[i]!];
      if (candidate && (best === -1 || compare(candidate, lists[best]![heads[best]!]!) < 0)) best = i;
    }
    if (best === -1) return out;
    out.push(lists[best]![heads[best]!]!);
    heads[best]! += 1;
  }
}
