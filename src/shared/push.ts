import type { Logger } from 'pino';
import type { Config } from '../core/config.js';

// Un aviso push, con la misma forma que manda el API 1 (`push-notification.service.js`, droplet): la 2.3.1 y la 2.5 lo leen igual.
export type PushNotice = {
  title: string;
  body: string;
  // Todo en texto: FCM solo acepta cadenas en `data`.
  data: Record<string, string>;
  // Agrupa en iOS y reemplaza en Android: un hilo por caballo, como el API 1.
  threadId: string;
  imageUrl: string | null;
  // El número rojo del ícono en iOS: los avisos sin leer de quien lo recibe (Luis, 12-Dic). Solo la 2.5 lo pone al día al leer; a la
  // 2.3.1 le sigue llegando el 1 del API 1.
  badge?: number;
  // Cuánto vale el aviso si el teléfono está apagado o sin red; después, FCM ya no lo entrega. Sin él, el plazo de FCM.
  ttlSeconds?: number;
};

export type PushResult = { sent: number; failed: number };

export interface PushSender {
  send(tokens: string[], notice: PushNotice): Promise<PushResult>;
}

export function isFid(target: string): boolean {
  return /^[A-Za-z0-9_-]{22}$/.test(target);
}

// FCM acepta hasta 500 tokens por envío.
const BATCH = 500;

type Messaging = { sendEachForMulticast(message: Record<string, unknown>): Promise<{ successCount: number; failureCount: number }> };

// El envío real, con firebase-admin, como el API 1. Apagado (fuera de producción, o sin `PUSH_ENABLED`) no carga Firebase ni
// manda nada: solo lo anota en el registro.
export class FirebasePush implements PushSender {
  private messaging: Promise<Messaging> | null = null;

  constructor(
    private readonly config: Config['push'],
    private readonly logger: Logger,
  ) {}

  async send(tokens: string[], notice: PushNotice): Promise<PushResult> {
    if (tokens.length === 0) return { sent: 0, failed: 0 };
    if (!this.config.enabled) {
      this.logger.info({ tokens: tokens.length, title: notice.title }, 'Push disabled, not sent');
      return { sent: 0, failed: 0 };
    }
    const messaging = await this.connect();
    let sent = 0;
    let failed = 0;
    // Dos destinos, como el panel de eAuction (decisión 46; scripts/panel/fcm-fid.sh): el token clásico de la 2.3.1 y el FID
    // de la 2.5 (Firebase Installation ID, 22 caracteres sin «:»), que va en `fids`.
    const fids = tokens.filter(isFid);
    const classic = tokens.filter((token) => !isFid(token));
    for (const [list, key] of [[classic, 'tokens'], [fids, 'fids']] as const) {
      for (let start = 0; start < list.length; start += BATCH) {
        const response = await messaging.sendEachForMulticast(fcmMessage(list.slice(start, start + BATCH), notice, key));
        sent += response.successCount;
        failed += response.failureCount;
      }
    }
    this.logger.info({ sent, failed, title: notice.title }, 'Push sent');
    return { sent, failed };
  }

  // Firebase se carga la primera vez que hace falta, con la cuenta de servicio del droplet.
  private connect(): Promise<Messaging> {
    this.messaging ??= (async () => {
      const { cert, getApps, initializeApp } = await import('firebase-admin/app');
      const { getMessaging } = await import('firebase-admin/messaging');
      const app = getApps()[0] ?? initializeApp({ credential: cert(this.config.serviceAccountPath) });
      return getMessaging(app) as unknown as Messaging;
    })();
    return this.messaging;
  }
}

// El canal Android de cada app. La 2.3.1 creó `equitime_chronometer_id` con el sonido del sistema, y un canal no cambia después
// de creado: la 2.5 usa uno nuevo con `first_call` (360_PUSH_20261211, hallazgo 2; Luis, 11-Dic). El FID es solo de la 2.5.
export const LEGACY_CHANNEL = 'equitime_chronometer_id';
export const CHANNEL_V25 = 'equitime_avisos';

// El mensaje del API 1, campo por campo: sonido `first_call`, el canal de la app que lo recibe, hilo y la imagen si la hay.
export function fcmMessage(targets: string[], notice: PushNotice, key: 'tokens' | 'fids' = 'tokens'): Record<string, unknown> {
  const { title, body, threadId, imageUrl, ttlSeconds } = notice;
  const expiration = ttlSeconds ? { 'apns-expiration': String(Math.floor(Date.now() / 1000) + ttlSeconds) } : {};
  return {
    [key]: targets,
    notification: { title, body, ...(imageUrl ? { image: imageUrl } : {}) },
    data: { ...notice.data, timestamp: new Date().toISOString() },
    apns: {
      headers: { 'apns-priority': '10', 'apns-push-type': 'alert', 'apns-collapse-id': threadId, ...expiration },
      payload: { aps: { alert: { title, body }, sound: 'first_call.caf', badge: key === 'fids' ? (notice.badge ?? 1) : 1, 'mutable-content': 1, 'thread-id': threadId } },
      ...(imageUrl ? { fcmOptions: { imageUrl } } : {}),
    },
    android: {
      priority: 'high',
      collapseKey: threadId,
      ...(ttlSeconds ? { ttl: ttlSeconds * 1000 } : {}),
      notification: {
        title,
        body,
        sound: 'first_call',
        channelId: key === 'fids' ? CHANNEL_V25 : LEGACY_CHANNEL,
        priority: 'high',
        defaultSound: false,
        defaultVibrateTimings: true,
        tag: threadId,
        ...(imageUrl ? { imageUrl } : {}),
      },
    },
  };
}
