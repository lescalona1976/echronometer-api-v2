import { Router } from 'express';

export const healthRoutes = Router();

// Público y sin dependencias: confirma que el proceso responde, sin revelar versiones internas.
healthRoutes.get('/', (_req, res) => {
  res.json({ status: 'ok' });
});
