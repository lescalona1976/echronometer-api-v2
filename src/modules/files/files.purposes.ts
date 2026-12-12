// Los destinos de las subidas de la app, de eAuction 2.0 (`files.purposes.ts`): la foto del perfil (02-MAS, 3.7), la del
// caballo y los archivos del trabajo (04-TRABAJOS, 4.6; 360 de archivos, 9-Dic). La extensión la pone el servidor según el
// tipo, nunca el nombre del archivo del teléfono. Sin HEIC: el teléfono la pasa a JPEG, porque la 2.3.1 en Android no la
// muestra y el API 1 la rechaza.
const MB = 1024 * 1024;

export type FileKind = { extension: string; maxBytes: number };

const photos = (maxBytes: number) => ({
  'image/jpeg': { extension: 'jpg', maxBytes },
  'image/png': { extension: 'png', maxBytes },
  'image/webp': { extension: 'webp', maxBytes },
});

export const FILE_PURPOSES = {
  avatar: { folder: 'avatar', kinds: photos(10 * MB) },
  horse: { folder: 'horse', kinds: photos(10 * MB) },
  workout: {
    folder: 'workout',
    kinds: {
      ...photos(25 * MB),
      'video/mp4': { extension: 'mp4', maxBytes: 500 * MB },
      // iOS graba en .mov.
      'video/quicktime': { extension: 'mov', maxBytes: 500 * MB },
      // La nota de voz: AAC en .m4a, como eAuction.
      'audio/mp4': { extension: 'm4a', maxBytes: 50 * MB },
      'audio/aac': { extension: 'aac', maxBytes: 50 * MB },
      'audio/mpeg': { extension: 'mp3', maxBytes: 50 * MB },
      'audio/wav': { extension: 'wav', maxBytes: 50 * MB },
    },
  },
  // Las fotos y las notas de voz de una transmisión en vivo (09-EN_VIVO). El video no: llega con el trabajo.
  live: {
    folder: 'live',
    kinds: { ...photos(25 * MB), 'audio/mp4': { extension: 'm4a', maxBytes: 50 * MB } },
  },
} as const satisfies Record<string, { folder: string; kinds: Record<string, FileKind> }>;

export type FilePurpose = keyof typeof FILE_PURPOSES;
export const PURPOSE_NAMES = Object.keys(FILE_PURPOSES) as [FilePurpose, ...FilePurpose[]];

export function fileKind(purpose: FilePurpose, contentType: string): FileKind | null {
  const kinds: Record<string, FileKind> = FILE_PURPOSES[purpose].kinds;
  return kinds[contentType] ?? null;
}

// Los archivos de un trabajo: a lo sumo estos en su lista (la columna de la 2.3.1 es un texto).
export const MAX_WORKOUT_FILES = 60;
