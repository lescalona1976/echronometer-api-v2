import { z } from 'zod';

// La ubicación del teléfono en la pista (copia de eAuction 2.0). La app ya la manda redondeada a 2 decimales.
export const weatherQuerySchema = z
  .object({
    lat: z.coerce.number().min(-90).max(90),
    lon: z.coerce.number().min(-180).max(180),
  })
  .strict();

export type WeatherQuery = z.infer<typeof weatherQuerySchema>;
