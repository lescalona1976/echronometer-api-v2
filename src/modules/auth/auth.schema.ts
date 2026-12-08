import { z } from 'zod';
import { MAIL_LANGUAGES } from '../../shared/mail.js';

// El idioma solo decide el de los correos. Si no llega, se usa el guardado en `user.language`.
const language = z.enum(MAIL_LANGUAGES).optional();

// La base guarda los correos en minúsculas (0 con mayúsculas en producción, 7-Dic): se compara igual.
const email = z
  .email()
  .max(255)
  .transform((value) => value.toLowerCase());

const password = z.string().min(6).max(255);

// Los datos del aparato, los mismos del login de eAuction 2.0 (01-ACCESO, sección 3).
const device = {
  deviceId: z.string().min(1).max(64),
  platform: z.string().min(1).max(16),
  deviceBrand: z.string().min(1).max(64),
  deviceModel: z.string().min(1).max(64),
  appVersion: z.string().min(1).max(32),
  osVersion: z.string().max(64).optional(),
};

export const loginSchema = z.object({ email, password, ...device, language }).strict();

export const registerSchema = z
  .object({
    firstName: z.string().trim().min(1).max(255),
    lastName: z.string().trim().min(1).max(255),
    email,
    password,
    phoneNumber: z.string().trim().max(255).optional(),
    ...device,
    language,
  })
  .strict();

export const verifyEmailSchema = z
  .object({ email, code: z.string().regex(/^\d{6}$/), ...device, language })
  .strict();

export const resendCodeSchema = z.object({ email, language }).strict();

export const changeEmailSchema = z.object({ email, password, newEmail: email, language }).strict();

export const forgotPasswordSchema = z.object({ email, language }).strict();

export const releaseDeviceSchema = z
  .object({ email, password, releaseDeviceId: z.string().min(1).max(64) })
  .strict();

export const refreshSchema = z
  .object({
    refreshToken: z.string().min(20).max(128),
    platform: z.string().min(1).max(16),
    appVersion: z.string().min(1).max(32),
  })
  .strict();

export const logoutSchema = z.object({ refreshToken: z.string().min(20).max(128) }).strict();

export type LoginInput = z.infer<typeof loginSchema>;
export type RegisterInput = z.infer<typeof registerSchema>;
export type VerifyEmailInput = z.infer<typeof verifyEmailSchema>;
export type ResendCodeInput = z.infer<typeof resendCodeSchema>;
export type ChangeEmailInput = z.infer<typeof changeEmailSchema>;
export type ForgotPasswordInput = z.infer<typeof forgotPasswordSchema>;
export type ReleaseDeviceInput = z.infer<typeof releaseDeviceSchema>;
export type RefreshInput = z.infer<typeof refreshSchema>;
export type LogoutInput = z.infer<typeof logoutSchema>;
