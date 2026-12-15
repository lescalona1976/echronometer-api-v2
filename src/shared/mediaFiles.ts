// Los archivos de `workout.media` como se pueden abrir en un navegador. La base los guarda de varias formas (medido el 13-Dic-2026
// en la copia): el nombre solo, la URL completa con `:443`, la URL sin `https://` y varios nombres separados por comas. Es la misma
// lectura tolerante del teléfono (360_ARCHIVOS, P11).

export type MediaKind = 'photo' | 'video' | 'audio';
export type PublicFile = { url: string; kind: MediaKind; type: string };

const PHOTO = new Set(['jpg', 'jpeg', 'png', 'webp', 'heic', 'gif']);
const VIDEO = new Set(['mp4', 'mov', 'm4v', '3gp']);
const AUDIO = new Set(['m4a', 'aac', 'mp3', 'wav', 'caf', 'ogg']);

// Manda la extensión, porque la 2.3.1 guardaba el tipo a mano. Con una excepción: lo que dice ser audio es audio, aunque termine en
// `.mp4`. Así guardó la app 594 notas de voz entre 2023 y 2025, sin pista de video.
export function mediaKindOf(url: string, type: string): MediaKind | null {
  const declared = type.trim().toLowerCase();
  if (declared.startsWith('audio')) return 'audio';
  const extension = /\.([a-z0-9]+)$/i.exec(url.split(/[?#]/)[0] ?? '')?.[1]?.toLowerCase() ?? '';
  if (PHOTO.has(extension)) return 'photo';
  if (VIDEO.has(extension)) return 'video';
  if (AUDIO.has(extension)) return 'audio';
  if (declared.startsWith('image')) return 'photo';
  if (declared.startsWith('video')) return 'video';
  return null;
}

// Las direcciones de un `filename`, siempre https y solo de nuestro bucket (`origin`, sin barra final). Lo demás se descarta: otro
// sitio, o una ruta del teléfono que la 2.3.1 guardó por error.
export function mediaUrls(filename: unknown, origin: string): string[] {
  if (typeof filename !== 'string' || !origin) return [];
  const bucket = new URL(origin);
  const dot = bucket.hostname.indexOf('.');
  // La forma equivocada que a veces devolvía el API 1: `<región>/<bucket>/<archivo>`.
  const swapped = `${bucket.hostname.slice(dot + 1)}/${bucket.hostname.slice(0, dot)}/`;
  const urls: string[] = [];
  for (const part of filename.split(',')) {
    const name = part.replace(/^[\s|;"'[\]{}<>]+|[\s|;"'[\]{}<>]+$/g, '');
    if (!name || name.startsWith('/') || /^(file|content):/i.test(name)) continue;
    let bare = name.replace(/^https?:\/\//i, '');
    const absolute = bare !== name || bare.startsWith(bucket.hostname);
    if (bare.startsWith(swapped)) bare = `${bucket.hostname}/${bare.slice(swapped.length)}`;
    else if (!absolute) bare = `${bucket.hostname}/${bare}`;
    try {
      const url = new URL(`https://${bare}`);
      if (url.host === bucket.host && url.pathname.length > 1 && !url.username) urls.push(url.toString());
    } catch {
      // Un nombre que no forma una dirección no se puede abrir.
    }
  }
  return urls;
}

// Las claves del bucket de un `filename`, en cualquiera de sus formas. Para borrar (`me/accountFiles.ts`).
export function mediaKeys(filename: unknown, origin: string): string[] {
  return mediaUrls(filename, origin).map((url) => {
    const path = new URL(url).pathname.slice(1);
    try {
      return decodeURIComponent(path);
    } catch {
      return path;
    }
  });
}

export function publicFiles(items: { filename?: unknown; type?: unknown }[], origin: string): PublicFile[] {
  const seen = new Set<string>();
  const files: PublicFile[] = [];
  for (const item of items) {
    const type = typeof item.type === 'string' ? item.type : '';
    for (const url of mediaUrls(item.filename, origin)) {
      const kind = mediaKindOf(url, type);
      if (!kind || seen.has(url)) continue;
      seen.add(url);
      files.push({ url, kind, type });
    }
  }
  return files;
}

// La lista de una columna `media` (caballo o perfil) en cualquiera de sus formas, como la lee el teléfono (`mediaItemsOf`,
// 360_ARCHIVOS, P11): la lista; el texto con la lista dentro, también dos veces; y el formato del panel, `{"media":[…]}`.
export function mediaItems(media: unknown): { filename?: unknown; type?: unknown }[] {
  let value = media;
  for (let i = 0; i < 2 && typeof value === 'string'; i++) {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value) && 'media' in value) return mediaItems((value as { media: unknown }).media);
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null) : [];
}

// La foto de un caballo o de un perfil: la primera que un navegador sabe mostrar (el HEIC del iPhone, no). Si no hay, vacío.
export function profilePhoto(media: unknown, origin: string): string {
  return publicFiles(mediaItems(media), origin).find((file) => file.kind === 'photo' && !/\.heic$/i.test(file.url))?.url ?? '';
}
