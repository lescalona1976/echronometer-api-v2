import { defineConfig } from 'vitest/config';

// Correrá contra la base de copia, por túnel SSH. No forma parte de `npm test`.
// Aún no hay pruebas de integración: llegan con el primer tramo que toque la base.
export default defineConfig({
  test: {
    include: ['tests/integration/**/*.itest.ts'],
    environment: 'node',
    fileParallelism: false,
    passWithNoTests: true,
  },
});
