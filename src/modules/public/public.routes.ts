import { randomBytes } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { AppError } from '../../core/errors.js';
import type { PublicShare } from '../workouts/workouts.model.js';
import { shareCodeParamsSchema } from '../workouts/workouts.schema.js';
import { deleteAccountPage, homePage, legalPage } from './infoPages.js';
import { logoFile, pageLang, sendPage, type Lang } from './page.js';
import { workoutMissingPage, workoutPage } from './workoutPage.js';

export type WorkoutLinks = {
  // El trabajo del código, o SHARE_LINK_NOT_FOUND (04-TRABAJOS, 4.7).
  shares: { publicShare(code: string): Promise<PublicShare> };
  // El bucket de los archivos: lo único de fuera que la página puede cargar.
  mediaOrigin: string;
};

// Las páginas web públicas del API 2.0, sin sesión, en español o en inglés según el navegador: la portada, los textos legales y cómo
// borrar la cuenta (Luis, 8-Dic-2026), en las mismas rutas del API 1, y el enlace de un trabajo (13-Dic).
export function publicRoutes(publicBaseUrl: string, links: WorkoutLinks): Router {
  const router = Router();
  const info = (render: (lang: Lang, nonce: string) => string) => (req: Request, res: Response) => {
    const nonce = randomBytes(16).toString('base64');
    sendPage(res, 200, render(pageLang(req.headers['accept-language']), nonce), nonce);
  };
  router.get('/', info((lang, nonce) => homePage(lang, nonce, publicBaseUrl)));
  router.get('/privacypolicy', info((lang, nonce) => legalPage('privacy', lang, nonce, publicBaseUrl)));
  router.get('/termsandconditions', info((lang, nonce) => legalPage('terms', lang, nonce, publicBaseUrl)));
  router.get('/deleteaccount', info((lang, nonce) => deleteAccountPage(lang, nonce, publicBaseUrl)));

  // 4.7: lo que abre quien recibe el enlace de un trabajo. El código es el permiso. Un código mal copiado y uno que ya no sirve dan la
  // misma página, con 404 y sin decir por qué.
  router.get('/w/:code', async (req, res) => {
    const lang = pageLang(req.headers['accept-language']);
    const nonce = randomBytes(16).toString('base64');
    const code = shareCodeParamsSchema.safeParse(req.params);
    const view = code.success ? await found(links.shares.publicShare(code.data.code)) : null;
    if (!view) return sendPage(res, 404, workoutMissingPage(lang, nonce), nonce);
    const url = `${publicBaseUrl}/w/${code.data!.code}`;
    return sendPage(res, 200, workoutPage(view, lang, nonce, url, `${publicBaseUrl}/share-logo.png`), nonce, links.mediaOrigin);
  });
  // El logo de la vista previa de WhatsApp, cuando el trabajo no comparte fotos.
  router.get('/share-logo.png', (_req, res) => {
    res.set({ 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400', 'Cross-Origin-Resource-Policy': 'cross-origin' }).send(logoFile());
  });
  return router;
}

// Solo «no existe» se vuelve null; una falla de la base sigue su camino al registro de errores.
async function found(share: Promise<PublicShare>): Promise<PublicShare | null> {
  try {
    return await share;
  } catch (error) {
    if (error instanceof AppError && error.code === 'SHARE_LINK_NOT_FOUND') return null;
    throw error;
  }
}
