import { z } from 'zod';
import { PURPOSE_NAMES } from './files.purposes.js';

// Pedir permiso para subir (02-MAS, 3.7; 04-TRABAJOS, 4.6). El avatar es del usuario del token: no lleva destino. La foto del
// caballo lleva `idHorse`; un archivo del trabajo, `idWorkout`; y uno de la transmisión en vivo, `idLive` (09-EN_VIVO).
export const fileUploadSchema = z
  .object({
    purpose: z.enum(PURPOSE_NAMES),
    contentType: z.string().min(1).max(100),
    size: z.number().int().positive(),
    idHorse: z.guid().optional(),
    idWorkout: z.guid().optional(),
    idLive: z.guid().optional(),
  })
  .strict()
  .superRefine((input, context) => {
    const wants = { avatar: null, horse: 'idHorse', workout: 'idWorkout', live: 'idLive' } as const;
    const needed = wants[input.purpose];
    for (const field of ['idHorse', 'idWorkout', 'idLive'] as const) {
      if (field === needed && input[field] === undefined) context.addIssue({ code: 'custom', path: [field], message: 'Required' });
      if (field !== needed && input[field] !== undefined) context.addIssue({ code: 'custom', path: [field], message: 'Not allowed' });
    }
  });

export type FileUploadInput = z.infer<typeof fileUploadSchema>;

// Los archivos del trabajo: quién lo ve (N4: «equipo» al subir) y, para una nota de voz, si se grabó durante el trabajo o después.
export const AUDIENCE_VALUES = ['public', 'team', 'private'] as const;
export type FileAudience = (typeof AUDIENCE_VALUES)[number];

export const fileCompleteSchema = z
  .object({
    ticket: z.string().min(1).max(4000),
    audience: z.enum(AUDIENCE_VALUES).optional(),
    moment: z.enum(['during', 'after']).optional(),
  })
  .strict();

export type FileCompleteInput = z.infer<typeof fileCompleteSchema>;

// 09-EN_VIVO: pasar al trabajo un archivo que ya subió en vivo. `audience` y `moment`, como al confirmar una subida.
export const fileFromLiveSchema = z
  .object({ idLive: z.guid(), key: z.string().min(1).max(255), audience: z.enum(AUDIENCE_VALUES).optional(), moment: z.enum(['during', 'after']).optional() })
  .strict();
export type FileFromLiveInput = z.infer<typeof fileFromLiveSchema>;

// 4.6: cambiar quién ve un archivo, o quitarlo. `ref` es su clave o su URL, como está en la lista.
export const fileAudienceSchema = z.object({ ref: z.string().min(1).max(1000), audience: z.enum(AUDIENCE_VALUES) }).strict();
export type FileAudienceInput = z.infer<typeof fileAudienceSchema>;

export const fileRefQuerySchema = z.object({ ref: z.string().min(1).max(1000) }).strict();
