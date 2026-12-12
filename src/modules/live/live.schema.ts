import { z } from 'zod';
import { DISTANCES, SURFACES } from '../workouts/workouts.model.js';
import { customColor, flag, lapTotals, weatherData } from '../workouts/workouts.schema.js';
import { LIVE_END_REASONS, LIVE_PHASES } from './live.model.js';

// 09-EN_VIVO, sección 2. Todos con `.strict()`: una clave desconocida es un error.
const id = z.guid();
const unique = (key: string) => (items: Record<string, unknown>[]) => new Set(items.map((item) => item[key])).size === items.length;

export const liveParamsSchema = z.object({ id }).strict();

// La foto completa. Lo que no viene queda vacío: no hay cambios parciales, así un envío perdido no deja huecos.
export const putLiveSchema = z
  .object({
    seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    phase: z.enum(LIVE_PHASES),
    // La salida, con los mismos valores del trabajo.
    distance: z.enum(DISTANCES),
    surface: z.enum(SURFACES).or(z.literal('')).default(''),
    customColor: customColor.default(''),
    elapsedMs: z.number().int().min(0).max(86_400_000),
    // Los acumulados en segundos con centésimas, como en `PUT /workouts/:id`.
    laps: lapTotals.default([]),
    horses: z
      .array(z.object({ idHorse: id, idScheduled: id.nullable().default(null) }).strict())
      .min(1)
      .max(20)
      .refine(unique('idHorse'), 'Each horse can appear only once'),
    weatherData: weatherData.nullable().default(null),
    comments: z.string().max(999).default(''),
    isVisibleComments: flag.default(0),
  })
  .strict();
export type PutLiveInput = z.infer<typeof putLiveSchema>;

export const endLiveSchema = z
  .object({
    reason: z.enum(LIVE_END_REASONS),
    workouts: z
      .array(z.object({ idHorse: id, idWorkout: id }).strict())
      .max(20)
      .refine(unique('idHorse'), 'Each horse can appear only once')
      .default([]),
  })
  .strict()
  .refine((body) => body.reason === 'saved' || body.workouts.length === 0, { path: ['workouts'], message: 'Only with reason saved' });
export type EndLiveInput = z.infer<typeof endLiveSchema>;
