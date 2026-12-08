// Los destinos de las subidas de la app, de eAuction 2.0 (`files.purposes.ts`). En este tramo solo la foto de perfil
// (02-MAS, 3.7). La extensión la pone el servidor según el tipo, nunca el nombre del archivo del teléfono.
const MB = 1024 * 1024;

export type FileKind = { extension: string; maxBytes: number };

export const FILE_PURPOSES = {
  avatar: {
    folder: 'avatar',
    kinds: {
      'image/jpeg': { extension: 'jpg', maxBytes: 10 * MB },
      'image/png': { extension: 'png', maxBytes: 10 * MB },
      'image/webp': { extension: 'webp', maxBytes: 10 * MB },
    },
  },
} as const satisfies Record<string, { folder: string; kinds: Record<string, FileKind> }>;

export type FilePurpose = keyof typeof FILE_PURPOSES;
export const PURPOSE_NAMES = Object.keys(FILE_PURPOSES) as [FilePurpose, ...FilePurpose[]];

export function fileKind(purpose: FilePurpose, contentType: string): FileKind | null {
  const kinds: Record<string, FileKind> = FILE_PURPOSES[purpose].kinds;
  return kinds[contentType] ?? null;
}
