import { readFileSync } from 'node:fs';
import type { Response } from 'express';
import { escapeHtml } from '../../shared/html.js';

// El marco de las páginas web públicas del API 2.0, con el molde de eAuction 2.0 (`sharePage.ts`, aprobado el 9-Nov-2026)
// y la marca y el dorado de eWorkout (maqueta de las páginas legales, aprobada por Luis el 8-Dic-2026). Lo usan la portada,
// los textos legales, cómo borrar la cuenta y la página del enlace de un trabajo (`/w/`).

export type Lang = 'es' | 'en';

export const STORES = {
  ios: 'https://apps.apple.com/app/id6444242846',
  android: 'https://play.google.com/store/apps/details?id=com.stelliscorp.eworkout',
};

// Español si el navegador lo prefiere; si no, inglés.
export function pageLang(acceptLanguage: string | undefined): Lang {
  const first = (acceptLanguage ?? '').split(',')[0]?.trim().toLowerCase() ?? '';
  return first.startsWith('es') ? 'es' : 'en';
}

const TAGLINE = { es: 'Cronómetro de trabajos de caballos', en: 'Horse workout stopwatch' } as const;

// El logo y las insignias van incrustados: la política de la página no deja cargar imágenes de otros sitios.
const assets = new Map<string, string>();
export function asset(name: string, type: string): string {
  let data = assets.get(name);
  if (!data) {
    data = `data:${type};base64,${readFileSync(new URL(`../../../assets/${name}`, import.meta.url)).toString('base64')}`;
    assets.set(name, data);
  }
  return data;
}
export const logoData = () => asset('page-logo.png', 'image/png');
// El mismo logo como archivo: WhatsApp no acepta una imagen incrustada en la vista previa.
export const logoFile = () => Buffer.from(logoData().split(',')[1] ?? '', 'base64');

// Las insignias oficiales: Apple solo publica hoy la de inglés; Google, la de cada idioma.
export function storeBadges(lang: Lang): string {
  const apple = asset('store-app-store.svg', 'image/svg+xml');
  const google = asset(`store-google-play-${lang}.png`, 'image/png');
  return `<div class="stores"><a class="store" href="${STORES.ios}"><img src="${apple}" alt="App Store" width="120" height="40"></a><a class="store" href="${STORES.android}"><img src="${google}" alt="Google Play" width="135" height="40"></a></div>`;
}

// La marca va en toda vista web: el logo de 64 px sobre placa blanca y EQUITIME CHRONOMETER, solo en inglés (Luis, 8-Dic).
export function brand(lang: Lang): string {
  return `<div class="brand"><img src="${logoData()}" alt="EquiTime Chronometer" width="64" height="64"><div><b>EQUITIME CHRONOMETER</b><span>${TAGLINE[lang]}</span></div></div>`;
}

// Solo sus estilos y su script (con nonce), las fuentes de Google y las imágenes incrustadas. Ni marcos ni formularios. La página de
// un trabajo suma las fotos, los videos y los audios de nuestro bucket (`mediaOrigin`), y de ningún otro sitio.
export function pageSecurityPolicy(nonce: string, mediaOrigin = ''): string {
  return [
    "default-src 'none'",
    `style-src 'nonce-${nonce}' https://fonts.googleapis.com`,
    'font-src https://fonts.gstatic.com',
    `img-src data:${mediaOrigin ? ` ${mediaOrigin}` : ''}`,
    ...(mediaOrigin ? [`media-src ${mediaOrigin}`] : []),
    `script-src 'nonce-${nonce}'`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

// Lo propio de cada página, sobre el mismo marco: sus estilos, sus etiquetas de cabecera y su script.
export function layout(lang: Lang, title: string, body: string, nonce: string, styles = '', extra: { head?: string; script?: string } = {}): string {
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<link rel="icon" type="image/png" href="${logoData()}">
<link rel="apple-touch-icon" href="${logoData()}">
${extra.head ?? ''}<title>${escapeHtml(title)} · EquiTime Chronometer</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@600;700&family=Libre+Franklin:wght@400;500;600&display=swap">
<style nonce="${nonce}">${STYLES}${styles}</style>
</head>
<body><div class="page">${body}</div>
<script nonce="${nonce}">${SCRIPT}${extra.script ?? ''}</script>
</body>
</html>`;
}

// Su propia política de contenido (la de helmet no deja estilos ni scripts en línea), sin caché, sin indexar y sin referer.
export function sendPage(res: Response, status: number, html: string, nonce: string, mediaOrigin = ''): void {
  res
    .status(status)
    .set({
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': pageSecurityPolicy(nonce, mediaOrigin),
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
      'Referrer-Policy': 'no-referrer',
    })
    .send(html);
}

// El dorado de la 2.3.1 (#DAA520) en el esquema de Material 3: `--mode` es el primario, claro y oscuro.
const STYLES = `
:root{--ground:#F6F1E8;--card:#fff;--ink:#1F1B13;--muted:#5E5446;--line:#E3D9C9;--soft:#FBF5EA;--mode:#78590C;--accent:#DAA520;--on-mode:#fff;--plate:#fff;--focus:#0065ce;
--display:"Barlow Condensed","Arial Narrow","Roboto Condensed",sans-serif;--body:"Libre Franklin","Helvetica Neue",Arial,sans-serif;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--ground:#15120C;--card:#211D15;--ink:#EDE6DA;--muted:#B5AA98;--line:#383126;--soft:#2A251B;--mode:#E9C46A;--on-mode:#241A00;--focus:#6fb0ff;color-scheme:dark}}
*{box-sizing:border-box}
body{margin:0;background:var(--ground);color:var(--ink);font-family:var(--body);font-size:15px;line-height:1.55;-webkit-text-size-adjust:100%}
.page{max-width:980px;margin:0 auto;padding-block:max(20px,env(safe-area-inset-top,0px)) max(32px,env(safe-area-inset-bottom,0px));padding-left:max(16px,env(safe-area-inset-left,0px));padding-right:max(16px,env(safe-area-inset-right,0px));display:grid;gap:18px}
.brand{display:flex;align-items:center;gap:12px}
.brand img{width:64px;height:64px;border-radius:16px;background:var(--plate);padding:4px;box-shadow:0 1px 2px rgba(40,30,10,.12);flex:none}
.brand div{display:grid;line-height:1.15}
.brand b{font-family:var(--display);font-weight:700;font-size:22px;letter-spacing:.04em}
.brand span{font-size:12.5px;color:var(--muted)}
.sheet{background:var(--card);border-radius:18px;padding:20px 18px 18px;display:grid;gap:12px;box-shadow:0 1px 2px rgba(40,30,10,.08);min-width:0}
.sheet h1{font-family:var(--display);font-weight:700;font-size:27px;line-height:1.1;margin:0;text-wrap:balance}
@media (min-width:640px){.sheet{padding:24px}}
.install{display:grid;gap:8px}.install span{font-size:13.5px;color:var(--muted)}
.stores{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
.store{display:block;line-height:0;border-radius:9px}
.store img{height:44px;width:auto;display:block}
a:focus-visible,button:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
`;

// Copiar el correo de soporte.
const SCRIPT = `
(function(){
  document.querySelectorAll('[data-copy]').forEach(function(btn){
    btn.addEventListener('click',function(){
      var done=function(){btn.textContent=btn.getAttribute('data-done');};
      if(navigator.clipboard)navigator.clipboard.writeText(btn.getAttribute('data-copy')).then(done,function(){});
    });
  });
})();
`;
