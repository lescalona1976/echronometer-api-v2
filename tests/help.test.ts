import { pino } from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { Db } from '../src/core/db.js';
import { helpItems } from '../src/modules/help/help.routes.js';
import { testConfig } from './testConfig.js';

// La ayuda «?» (06-AYUDA, 9-Dic-2026): la tabla `help` tal como está en producción, con la fila 12 repetida y el id 0.
const row = (id: number, position: number, file: string, title = `Help ${id}`) => ({
  id, position, titleEs: title, titleEn: title, descriptionEs: null, descriptionEn: '', fileEs: `${file}_es.mp4`, fileEn: `${file}_en.mp4`,
});
const TABLE = [
  row(2, 0, '2_singup'),
  row(0, 1, '0_singin'),
  row(1, 2, '1_resetpassword'),
  row(11, 11, '11_horse_function'),
  row(12, 12, '11_horse_function'),
  row(13, 13, '13_calendar'),
  { ...row(16, 16, 'x'), fileEs: '', fileEn: null },
];

function fakeDb(rows: unknown[]) {
  const calls: string[] = [];
  const db = {
    query: async (sql: string) => {
      calls.push(sql);
      return [rows, []];
    },
  } as unknown as Db;
  return { db, calls };
}

describe('GET /help', () => {
  it('drops the repeated row 12 and the rows without files, keeps id 0 and the order', () => {
    const items = helpItems(TABLE);
    expect(items.map((item) => item.id)).toEqual([2, 0, 1, 11, 13]);
    expect(items[0]).toEqual({
      id: 2, position: 0, titleEs: 'Help 2', titleEn: 'Help 2', descriptionEs: '', descriptionEn: '',
      fileEs: '2_singup_es.mp4', fileEn: '2_singup_en.mp4',
    });
  });

  it('is public, sorted by position and id, with the video base and a short cache', async () => {
    const { db, calls } = fakeDb(TABLE);
    const app = createApp({ logger: pino({ level: 'silent' }), db, config: testConfig });
    const res = await request(app).get('/help');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    expect(res.body.videoBaseUrl).toBe('https://api.example.invalid/assets/help/videos');
    expect(res.body.help).toHaveLength(5);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/FROM help ORDER BY position ASC, id ASC/);
  });

  it('answers an empty list, not 404, when the table is empty', async () => {
    const app = createApp({ logger: pino({ level: 'silent' }), db: fakeDb([]).db, config: testConfig });
    const res = await request(app).get('/help');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ videoBaseUrl: 'https://api.example.invalid/assets/help/videos', help: [] });
  });

  it('hides the details when the database fails', async () => {
    const db = { query: async () => { throw new Error('connection lost'); } } as unknown as Db;
    const app = createApp({ logger: pino({ level: 'silent' }), db, config: testConfig });
    const res = await request(app).get('/help');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
  });
});
