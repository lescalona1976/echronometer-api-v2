import { describe, expect, it } from 'vitest';
import { MeRepository } from '../src/modules/me/me.repository.js';

// Su id fuera de las listas `idUserShared` al borrar la cuenta (decisión 3 de 02-MAS, Luis 8-Dic).
describe("MeRepository.withoutUser", () => {
  const me = "1831866a-d0a8-4100-b0fe-c15962da7c93";
  const other = "ed24ff91-0710-4c55-9d38-0b1f3f6a2c11";

  it("quita su id y deja los demás en su orden", () => {
    expect(MeRepository.withoutUser(`${other},${me}`, me)).toBe(other);
    expect(MeRepository.withoutUser(`${me},${other},${me}`, me)).toBe(other);
  });

  it("con espacios, como los recorta el API 1", () => {
    expect(MeRepository.withoutUser(`${other}, ${me}`, me)).toBe(other);
  });

  it("si solo estaba él, la lista queda en null", () => {
    expect(MeRepository.withoutUser(me, me)).toBeNull();
    expect(MeRepository.withoutUser(`${me},`, me)).toBeNull();
  });

  it("no toca un id que solo contiene el suyo como pedazo", () => {
    expect(MeRepository.withoutUser(`x${me}`, me)).toBe(`x${me}`);
  });
});
