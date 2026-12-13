import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { PushSender } from '../../shared/push.js';
import { isOldNews, noticeContent, type NoticeKind, type WorkoutsStore } from './workouts.model.js';

export interface WorkoutNoticeSink {
  // Nunca falla ni hace esperar: el trabajo ya quedó guardado.
  created(idActor: string, idWorkout: string, kind: NoticeKind): void;
}

// 4.2, el aviso al crear un trabajo agendado o ejecutado, y al ejecutar un agendado. Lo mismo que el API 1 (fcm.service.js,
// droplet): una fila en `notification` por destinatario y el push a sus teléfonos. Va después de responder, como el push del
// API 1 («fire-and-forget»), y su error solo se anota.
export class WorkoutNotices implements WorkoutNoticeSink {
  constructor(
    private readonly store: WorkoutsStore,
    private readonly push: PushSender,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  created(idActor: string, idWorkout: string, kind: NoticeKind): void {
    void this.deliver(idActor, idWorkout, kind).catch((error: unknown) => {
      this.logger.error({ err: error, idWorkout, kind }, 'Workout notice failed');
    });
  }

  // Devuelve a quiénes avisó: las pruebas lo esperan con `await`.
  async deliver(idActor: string, idWorkout: string, kind: NoticeKind): Promise<{ recipients: number; sent: number; failed: number }> {
    const [subject, recipients] = await Promise.all([this.store.noticeSubject(idActor, idWorkout), this.store.noticeRecipients(idActor, idWorkout)]);
    if (!subject || recipients.length === 0) return { recipients: 0, sent: 0, failed: 0 };
    // Ni fila en la bandeja ni push (Luis, 12-Dic).
    if (isOldNews(kind, subject, this.now())) return { recipients: 0, sent: 0, failed: 0 };
    const content = noticeContent(kind, subject, idActor);
    // Un id por aviso, en las filas y en el push (08-AVISOS, § 4). El `payload` guardado no cambia: la 2.3.1 lo lee igual.
    const idNotification = `notif_${randomUUID()}`;
    // Primero las filas: el número del ícono cuenta también este aviso.
    await this.store.saveNotices(recipients, idNotification, content.title, content.body, JSON.stringify(content.payload));
    const groups = new Map<number, string[]>();
    for (const { token, unread } of await this.store.pushTargets(recipients)) groups.set(unread, [...(groups.get(unread) ?? []), token]);
    const data = { ...Object.fromEntries(Object.entries(content.payload).map(([key, value]) => [key, String(value)])), idNotification };
    const notice = { title: content.title, body: content.body, data, threadId: `workout-${subject.idHorse || 'unassigned'}`, imageUrl: content.imageUrl };
    // Un envío por número: FCM manda el mismo mensaje a toda la lista.
    const sends = await Promise.all([...groups].map(([badge, tokens]) => this.push.send(tokens, { ...notice, badge })));
    const sum = (key: 'sent' | 'failed') => sends.reduce((total, result) => total + result[key], 0);
    return { recipients: recipients.length, sent: sum('sent'), failed: sum('failed') };
  }
}
