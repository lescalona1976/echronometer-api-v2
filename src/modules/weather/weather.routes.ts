import { Router, type RequestHandler } from 'express';
import { validate } from '../../middleware/validate.js';
import type { TokenClaims } from '../../shared/tokens.js';
import { weatherQuerySchema, type WeatherQuery } from './weather.schema.js';
import type { WeatherService } from './weather.service.js';

// `GET /weather?lat=&lon=` (07-CLIMA), copia de eAuction 2.0. Con sesión: la identidad sale del token.
export function weatherRoutes(requireAuth: RequestHandler, service: WeatherService): Router {
  const router = Router();

  router.get('/', requireAuth, validate(weatherQuerySchema, 'query'), async (_req, res) => {
    const { idUser } = res.locals.auth as TokenClaims;
    res.json(await service.current(idUser, res.locals.query as WeatherQuery));
  });

  return router;
}
