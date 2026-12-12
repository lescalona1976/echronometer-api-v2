import { z } from 'zod';
import { DISTANCES, SURFACES, TRACK_CONDITIONS, WORKOUT_TYPES } from './workouts.model.js';

// 04-TRABAJOS, sección 4. Todos con `.strict()`: una clave desconocida es un error.

const id = z.guid();
const text = z.string().trim().max(255);

// La hora del teléfono, sin zona, como la guarda la 2.3.1. La base es DATETIME sin fracción: la fracción se descarta.
const localDateTime = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?$/, 'Expected a local date and time, like 2026-12-08T06:42:10')
  .transform((value) => (value.length === 16 ? `${value}:00` : value.slice(0, 19)));

// El clima con las claves que guarda la 2.3.1 (649 trabajos, 8-Dic). El mismo esquema estricto de eAuction.
export const weatherData = z
  .object({
    temperature: z.number(),
    humidity: z.number(),
    windSpeed: z.number(),
    windDirection: z.string().max(10),
    condition: z.string().max(40),
    visibility: z.number(),
    pressure: z.number(),
    recordedAt: z.string().max(40),
  })
  .partial()
  .strict();

// Un acumulado desde la raya, en segundos con centésimas (eAuction, `workouts.schema.ts`).
const lapTotal = z
  .number()
  .positive()
  .max(3600)
  .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6, 'At most two decimals');

// Los acumulados, crecientes. El trabajo pide al menos uno; la transmisión en vivo (09-EN_VIVO) empieza sin ninguno.
export const lapTotals = z
  .array(lapTotal)
  .max(30)
  .refine((totals) => totals.every((total, index) => index === 0 || Math.round(total * 100) > Math.round(totals[index - 1]! * 100)), {
    message: 'Each lap total must be greater than the previous one',
  });

export const flag = z.union([z.literal(0), z.literal(1)]);

// El color como número de Flutter (la forma de 1.086 de los 3.597 trabajos).
export const customColor = z.string().regex(/^\d{1,10}$/, 'Expected a color number').or(z.literal(''));

export const workoutParamsSchema = z.object({ id }).strict();

// 4.2b: el caballo al que se pasaría el trabajo.
export const horseChangeQuerySchema = z.object({ idHorse: id }).strict();
export type HorseChangeQuery = z.infer<typeof horseChangeQuerySchema>;

export const putWorkoutSchema = z
  .object({
    baseVersion: z.number().int().min(0),
    idHorse: id.nullable().optional(),
    date: localDateTime.optional(),
    // El desfase con UTC de la hora del lugar, en minutos (Costa Rica: −360). Lo toma el teléfono al cronometrar (04 § 7.5).
    utcOffset: z.number().int().min(-720).max(840).nullable().optional(),
    laps: lapTotals.min(1).optional(),
    trainer: text.optional(),
    jockey: text.optional(),
    racecourse: text.optional(),
    surface: z.enum(SURFACES).or(z.literal('')).optional(),
    distance: z.enum(DISTANCES).or(z.literal('')).optional(),
    workoutType: z.enum(WORKOUT_TYPES).or(z.literal('')).optional(),
    trackCondition: z.enum(TRACK_CONDITIONS).optional(),
    weatherData: weatherData.nullable().optional(),
    customColor: customColor.optional(),
    isCalendar: flag.optional(),
    comments: z.string().max(999).optional(),
    isVisibleComments: flag.optional(),
    sessionId: id.nullable().optional(),
    actualDistanceFurlongs: z.number().int().min(1).max(10).nullable().optional(),
  })
  .strict();

export const workoutMarksSchema = z
  .object({ isFavorite: z.boolean().optional(), isNew: z.boolean().optional() })
  .strict()
  .refine((body) => body.isFavorite !== undefined || body.isNew !== undefined, 'Nothing to update');

export const commentSchema = z
  .object({ id, comments: z.string().trim().min(1).max(999), isVisibleComments: flag.default(0) })
  .strict();

export type PutWorkoutInput = z.infer<typeof putWorkoutSchema>;
export type WorkoutMarksInput = z.infer<typeof workoutMarksSchema>;
export type CommentInput = z.infer<typeof commentSchema>;

// 4.7: los interruptores de la 2.3.1 (`sharePhoto`, `shareVideo`, `shareAudio` y `shareMoreI`). Lo básico va siempre.
export const shareLinkSchema = z
  .object({
    photos: z.boolean().default(false),
    videos: z.boolean().default(false),
    audios: z.boolean().default(false),
    details: z.boolean().default(false),
  })
  .strict();
export type ShareLinkInput = z.infer<typeof shareLinkSchema>;

// El código del enlace: 128 bits en base64url, como el de Caballos.
export const shareCodeParamsSchema = z.object({ code: z.string().regex(/^[A-Za-z0-9_-]{22}$/) }).strict();
