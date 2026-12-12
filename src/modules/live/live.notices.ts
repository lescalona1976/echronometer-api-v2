import type { Logger } from 'pino';
import { isFid, type PushSender } from '../../shared/push.js';
import type { WorkoutsStore } from '../workouts/workouts.model.js';
import { LIVE_TIMEOUT_SECONDS, liveNotice, type LivePhase, type LiveRecipient } from './live.model.js';

export interface LiveNoticeSink {
  // Nunca falla ni hace esperar: la transmisión ya está abierta.
  started(live: { id: string; phase: LivePhase }, recipients: LiveRecipient[], actor: { idUser: string; name: string }): void;
}

// El aviso «en vivo»: uno por persona, solo a la 2.5 (el FID), porque la 2.3.1 no puede abrir esta transmisión (Luis, 12-Dic). No
// queda en la bandeja ni suma al número del ícono: cuando termina, llega el aviso del trabajo.
export class LiveNotices implements LiveNoticeSink {
  constructor(
    private readonly store: Pick<WorkoutsStore, 'pushTargets'>,
    private readonly push: PushSender,
    private readonly logger: Logger,
  ) {}

  started(live: { id: string; phase: LivePhase }, recipients: LiveRecipient[], actor: { idUser: string; name: string }): void {
    void this.deliver(live, recipients, actor).catch((error: unknown) => {
      this.logger.error({ err: error, idLive: live.id }, 'Live notice failed');
    });
  }

  // Las pruebas lo esperan con `await`.
  async deliver(live: { id: string; phase: LivePhase }, recipients: LiveRecipient[], actor: { idUser: string; name: string }): Promise<void> {
    // Un grupo por lista de caballos: cada persona lee solo los nombres de los suyos.
    const groups = new Map<string, LiveRecipient[]>();
    for (const person of recipients) {
      const key = person.horses.map((horse) => horse.idHorse).join();
      groups.set(key, [...(groups.get(key) ?? []), person]);
    }
    await Promise.all(
      [...groups.values()].map(async (people) => {
        const { title, body, data } = liveNotice(live, people[0]!, actor);
        // El número del ícono es por persona: se manda el que ya tenía, para no cambiarlo.
        const byUnread = new Map<number, string[]>();
        for (const { token, unread } of await this.store.pushTargets(people.map((person) => person.idUser))) {
          if (isFid(token)) byUnread.set(unread, [...(byUnread.get(unread) ?? []), token]);
        }
        await Promise.all(
          [...byUnread].map(([badge, tokens]) =>
            this.push.send(tokens, { title, body, data, threadId: `live-${live.id}`, imageUrl: null, badge, ttlSeconds: LIVE_TIMEOUT_SECONDS }),
          ),
        );
      }),
    );
  }
}
