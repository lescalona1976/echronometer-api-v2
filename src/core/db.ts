import { createPool, type Pool } from 'mysql2/promise';
import type { Config } from './config.js';

export type Db = Pool;

export function createDb(config: Config['db']): Db {
  return createPool({
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.name,
    connectionLimit: config.connectionLimit,
    charset: 'utf8mb4',
    // Una sola sentencia por consulta: encadenar SQL es imposible por diseño.
    multipleStatements: false,
  });
}
