import { z } from 'zod';

// Las preferencias del cronómetro de la 2.3.1 (`cmp_preferences.dart`), con sus valores por defecto (02-MAS, 3.5). La
// 2.3.1 las guarda como texto; aquí van con su tipo. Los colores son enteros ARGB, como `Color.toARGB32()`.
export const WORKOUT_SURFACES = ['Artificial', 'Dirt', 'Turf'] as const;
export const HORSE_COLORS = ['Unassigned', 'Black', 'Chestnut', 'Brown / Dark Brown', 'Grey / Roan', 'White'] as const;

// 0xFF000000: negro opaco, el valor por defecto de la 2.3.1.
const BLACK = 4278190080;
const argb = z.number().int().min(0).max(0xffffffff);

export const chronometerSchema = z
  .object({
    workoutSurface: z.enum(WORKOUT_SURFACES),
    unassignedHorseColor: z.enum(HORSE_COLORS),
    workoutColor: argb,
    lapFontColor: argb,
    partialFontColor: argb,
    totalFontColor: argb,
    speedFontColor: argb,
    isFirstCall: z.boolean(),
    isPaddock: z.boolean(),
    isHorseRunning: z.boolean(),
    isSaveOnStop: z.boolean(),
    useVolumeButtons: z.boolean(),
  })
  .strict();

export type ChronometerPreferences = z.infer<typeof chronometerSchema>;

export const CHRONOMETER_DEFAULTS: ChronometerPreferences = {
  workoutSurface: 'Dirt',
  unassignedHorseColor: 'Unassigned',
  workoutColor: BLACK,
  lapFontColor: BLACK,
  partialFontColor: BLACK,
  totalFontColor: BLACK,
  speedFontColor: BLACK,
  isFirstCall: false,
  isPaddock: false,
  isHorseRunning: false,
  isSaveOnStop: false,
  useVolumeButtons: true,
};

// Lo guardado, clave por clave: la que falte o no valga toma su valor por defecto. Así una fila escrita a mano o por
// una versión vieja nunca rompe la lectura.
export function readChronometer(stored: unknown): ChronometerPreferences {
  const source = stored && typeof stored === 'object' ? (stored as Record<string, unknown>) : {};
  const shape = chronometerSchema.shape;
  const result: Record<string, unknown> = { ...CHRONOMETER_DEFAULTS };
  for (const key of Object.keys(shape) as (keyof ChronometerPreferences)[]) {
    const parsed = shape[key].safeParse(source[key]);
    if (parsed.success) result[key] = parsed.data;
  }
  return result as ChronometerPreferences;
}
