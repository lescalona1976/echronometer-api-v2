import { randomBytes } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { deleteAccountPage, homePage, legalPage } from './infoPages.js';
import { pageLang, sendPage, type Lang } from './page.js';

// Las páginas web públicas del API 2.0, sin sesión. Por ahora, la portada, los textos legales y cómo borrar la cuenta
// (Luis, 8-Dic-2026): las mismas rutas del API 1, en español o en inglés según el navegador.
export function publicRoutes(publicBaseUrl: string): Router {
  const router = Router();
  const info = (render: (lang: Lang, nonce: string) => string) => (req: Request, res: Response) => {
    const nonce = randomBytes(16).toString('base64');
    sendPage(res, 200, render(pageLang(req.headers['accept-language']), nonce), nonce);
  };
  router.get('/', info((lang, nonce) => homePage(lang, nonce, publicBaseUrl)));
  router.get('/privacypolicy', info((lang, nonce) => legalPage('privacy', lang, nonce, publicBaseUrl)));
  router.get('/termsandconditions', info((lang, nonce) => legalPage('terms', lang, nonce, publicBaseUrl)));
  router.get('/deleteaccount', info((lang, nonce) => deleteAccountPage(lang, nonce, publicBaseUrl)));
  return router;
}
