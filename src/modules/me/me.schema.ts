import { z } from 'zod';
import { chronometerSchema } from './me.preferences.js';

// 02-MAS, 3.2. Sin `email`: el correo es de solo lectura (Luis, 8-Dic-2026).
export const updateProfileSchema = z
  .object({
    firstName: z.string().trim().min(1).max(255).optional(),
    lastName: z.string().trim().min(1).max(255).optional(),
    phoneNumber: z.string().trim().max(255).optional(),
    // Solo para quitar la foto. Ponerla es cosa de `POST /files/uploads`, que verifica el archivo y su dueño: con un
    // valor libre se podría apuntar al archivo de otro usuario (eAuction, decisión de Luis del 5-Nov-2026).
    profileMedia: z.null().optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, 'Nothing to update');

export const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1).max(255),
    newPassword: z.string().min(6).max(255),
  })
  .strict();

export const deleteAccountSchema = z.object({ currentPassword: z.string().min(1).max(255) }).strict();

// 02-MAS, 3.5: las 12 preferencias y la hora del teléfono en que el usuario las cambió.
export const preferencesSchema = z
  .object({
    chronometer: chronometerSchema,
    updatedAt: z.iso.datetime({ offset: true }),
  })
  .strict();

// 02-MAS, 3.6: los mismos topes que `emailSuggestionSchema` del API actual.
export const supportSchema = z.object({ message: z.string().trim().min(10).max(1000) }).strict();

export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
export type DeleteAccountInput = z.infer<typeof deleteAccountSchema>;
export type PreferencesInput = z.infer<typeof preferencesSchema>;
export type SupportInput = z.infer<typeof supportSchema>;

// El token de FCM del aparato, como eAuction 2.0.
export const pushTokenSchema = z.object({ fcmToken: z.string().min(1).max(255) }).strict();
export type PushTokenInput = z.infer<typeof pushTokenSchema>;
