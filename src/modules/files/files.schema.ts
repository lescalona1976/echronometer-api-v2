import { z } from 'zod';
import { PURPOSE_NAMES } from './files.purposes.js';

// Pedir permiso para subir (02-MAS, 3.7). El avatar es del usuario del token: no lleva destino.
export const fileUploadSchema = z
  .object({
    purpose: z.enum(PURPOSE_NAMES),
    contentType: z.string().min(1).max(100),
    size: z.number().int().positive(),
  })
  .strict();

export type FileUploadInput = z.infer<typeof fileUploadSchema>;

export const fileCompleteSchema = z.object({ ticket: z.string().min(1).max(4000) }).strict();

export type FileCompleteInput = z.infer<typeof fileCompleteSchema>;
