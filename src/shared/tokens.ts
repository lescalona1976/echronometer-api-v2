import jwt from 'jsonwebtoken';

const ISSUER = 'echronometer-api-v2';

// Lleva lo mínimo: un JWT se lee sin clave. Grupo y estado se consultan frescos en la base.
export type TokenClaims = { idUser: string; deviceId: string };

export class Tokens {
  constructor(
    private readonly secret: string,
    private readonly ttlSeconds: number,
  ) {}

  get expiresInSeconds(): number {
    return this.ttlSeconds;
  }

  sign(claims: TokenClaims): string {
    return jwt.sign({ deviceId: claims.deviceId }, this.secret, {
      algorithm: 'HS256',
      issuer: ISSUER,
      subject: claims.idUser,
      expiresIn: this.ttlSeconds,
    });
  }

  verify(token: string): TokenClaims {
    const payload = jwt.verify(token, this.secret, { algorithms: ['HS256'], issuer: ISSUER });
    if (typeof payload === 'string' || !payload.sub || typeof payload.deviceId !== 'string') {
      throw new Error('Invalid token payload');
    }
    return { idUser: payload.sub, deviceId: payload.deviceId };
  }
}
