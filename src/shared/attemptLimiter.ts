export type LimiterRules = { max: number; windowMs: number };

type Entry = { count: number; firstAt: number };

const PURGE_ABOVE = 500;

// Cuenta intentos por clave dentro de una ventana. En memoria, porque corre una sola instancia.
export class AttemptLimiter {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly rules: LimiterRules,
    private readonly now: () => number = Date.now,
  ) {}

  isBlocked(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    if (this.now() - entry.firstAt > this.rules.windowMs) {
      this.entries.delete(key);
      return false;
    }
    return entry.count >= this.rules.max;
  }

  register(key: string): void {
    const now = this.now();
    if (this.entries.size > PURGE_ABOVE) this.purge(now);
    const entry = this.entries.get(key);
    if (!entry || now - entry.firstAt > this.rules.windowMs) this.entries.set(key, { count: 1, firstAt: now });
    else entry.count += 1;
  }

  clear(key: string): void {
    this.entries.delete(key);
  }

  private purge(now: number): void {
    for (const [key, entry] of this.entries) {
      if (now - entry.firstAt > this.rules.windowMs) this.entries.delete(key);
    }
  }
}

// Login: solo se cuentan los fallos, porque cada arranque de la app es un login y un límite que
// contara los aciertos bloquearía gente real en plena mañana de trabajos.
export const LOGIN_RULES: LimiterRules = { max: 20, windowMs: 15 * 60 * 1000 };

// Alta: se cuenta cada intento, porque la ruta es pública y envía correos.
// Reseteo: por IP y también por correo, porque cambiar de IP no debe bastar para machacar una cuenta.
export const RESET_IP_RULES: LimiterRules = { max: 10, windowMs: 60 * 60 * 1000 };
export const RESET_EMAIL_RULES: LimiterRules = { max: 3, windowMs: 60 * 60 * 1000 };

// Clave actual: una sesión robada no debe poder probar claves sin freno.
export const PASSWORD_CHECK_RULES: LimiterRules = { max: 5, windowMs: 15 * 60 * 1000 };

// Soporte (02-MAS, 3.6): cada mensaje es un correo, así que se cuentan todos.
export const SUPPORT_RULES: LimiterRules = { max: 5, windowMs: 60 * 60 * 1000 };

export const REGISTER_RULES: LimiterRules = { max: 10, windowMs: 60 * 60 * 1000 };

// Reenvío del código de correo: 10 por hora por IP (01-ACCESO, 3.4). Los límites por usuario viven en la base.
export const EMAIL_CODE_IP_RULES: LimiterRules = { max: 10, windowMs: 60 * 60 * 1000 };
