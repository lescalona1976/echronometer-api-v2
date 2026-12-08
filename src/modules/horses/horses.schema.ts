import { z } from 'zod';
import { ASSIGNABLE, GENDERS, GRANTABLE } from './horses.model.js';

// 03-CABALLOS, sección 4. Todos con `.strict()`: una clave desconocida es un error.

// Los ids de la base son UUID de 36 (8-Dic). Se acepta cualquier forma 8-4-4-4-12, también el caballo de ceros.
const id = z.guid();

// Redondea a 2 decimales, como la base (`decimal(6,2)` y `decimal(4,2)`): así el reintento compara igual que lo guardado.
const decimal = (max: number) =>
  z
    .number()
    .min(0)
    .max(max)
    .nullable()
    .transform((value) => (value === null ? null : Math.round(value * 100) / 100));

// Los topes de las columnas (4.2). El nombre más corto de la base tiene 3 caracteres.
const horseFields = {
  name: z.string().trim().min(2).max(255),
  registrationNumber: z.string().trim().max(100),
  gender: z.enum(GENDERS),
  color: z.string().trim().max(255),
  breed: z.string().trim().max(100),
  sire: z.string().trim().max(255),
  dame: z.string().trim().max(255),
  dob: z.iso.date().nullable(),
  weight: decimal(9999.99),
  height: decimal(99.99),
};

export const horseParamsSchema = z.object({ id }).strict();
export const horseUserParamsSchema = z.object({ id, idUser: id }).strict();
// 128 bits en base64url: 22 caracteres (4.10).
export const tokenParamsSchema = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{22}$/) }).strict();
export const legacyParamsSchema = z.object({ ref: id }).strict();

export const putHorseSchema = z
  .object({
    baseVersion: z.number().int().min(0),
    idAccess: id.optional(),
    name: horseFields.name.optional(),
    registrationNumber: horseFields.registrationNumber.optional(),
    gender: horseFields.gender.optional(),
    color: horseFields.color.optional(),
    breed: horseFields.breed.optional(),
    sire: horseFields.sire.optional(),
    dame: horseFields.dame.optional(),
    dob: horseFields.dob.optional(),
    weight: horseFields.weight.optional(),
    height: horseFields.height.optional(),
  })
  .strict();

export const marksSchema = z
  .object({ isFavorite: z.boolean().optional(), isNew: z.boolean().optional() })
  .strict()
  .refine((body) => body.isFavorite !== undefined || body.isNew !== undefined, 'Nothing to update');

export const setAccessSchema = z.object({ accessType: z.enum(ASSIGNABLE) }).strict();
export const shareLinkSchema = z.object({ accessType: z.enum(GRANTABLE) }).strict();

export const changesQuerySchema = z
  .object({
    cursor: z.string().max(512).optional(),
    limit: z.coerce.number().int().min(1).max(500).default(200),
  })
  .strict();

export type PutHorseInput = z.infer<typeof putHorseSchema>;
export type MarksInput = z.infer<typeof marksSchema>;
export type SetAccessInput = z.infer<typeof setAccessSchema>;
export type ShareLinkInput = z.infer<typeof shareLinkSchema>;
export type ChangesQuery = z.infer<typeof changesQuerySchema>;
