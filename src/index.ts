import { createApp } from './app.js';
import { loadConfig } from './core/config.js';
import { createDb } from './core/db.js';
import { createLogger } from './core/logger.js';

const config = loadConfig();
const logger = createLogger(config.logLevel);
const db = createDb(config.db);
const app = createApp({ logger, db, config });

const server = app.listen(config.port, config.host, () => {
  logger.info({ host: config.host, port: config.port, env: config.env }, 'API listening');
});

// Termina las peticiones en curso antes de salir, para que un despliegue no corte a nadie.
function shutdown(signal: string): void {
  logger.info({ signal }, 'Shutting down');
  server.close(() => {
    void db.end().finally(() => process.exit(0));
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
