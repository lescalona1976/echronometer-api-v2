import { AppError } from '../../core/errors.js';
import { requireActiveUser } from '../../shared/activeUser.js';
import type { FileStore } from '../../shared/fileStorage.js';
import { MESSAGES } from '../../shared/messages.js';
import type { AuthRepository } from '../auth/auth.repository.js';
import { isBlocked } from '../horses/horses.model.js';
import { canCreateIn } from '../workouts/workouts.model.js';
import { liveStatus, liveView, type LiveHorseInput, type LiveRecord, type LiveSnapshot, type LiveStore } from './live.model.js';
import type { LiveNoticeSink } from './live.notices.js';
import type { EndLiveInput, PutLiveInput } from './live.schema.js';

const notFound = () => new AppError('LIVE_NOT_FOUND', MESSAGES.LIVE_NOT_FOUND);

// 09-EN_VIVO. La transmisión nunca crea ni cambia un trabajo: el trabajo lo guarda el teléfono, como siempre.
export class LiveService {
  constructor(
    private readonly users: AuthRepository,
    private readonly store: LiveStore,
    private readonly fileStore: FileStore,
    private readonly notices?: LiveNoticeSink,
  ) {}

  // Crea o actualiza con la foto completa. Al crearla, avisa.
  async put(idUser: string, idLive: string, input: PutLiveInput) {
    const ids = input.horses.map((horse) => horse.idHorse);
    const [user, existing, levels] = await Promise.all([requireActiveUser(this.users, idUser), this.store.find(idLive), this.store.levels(idUser, ids)]);
    if (existing && existing.createdBy !== idUser) throw notFound();
    const horses = this.trainable(input.horses, levels, existing !== null);

    const { horses: _horses, laps, ...rest } = input;
    const snapshot: LiveSnapshot = { ...rest, laps: laps.map((total) => Math.round(total * 100) * 10) };
    const result = await this.store.save(idUser, idLive, snapshot, horses);
    if (result.status === 'not_found') throw notFound();
    if (result.status === 'ended') throw new AppError('LIVE_ENDED', MESSAGES.LIVE_ENDED);
    if (result.status === 'no_audience') throw new AppError('LIVE_NO_AUDIENCE', MESSAGES.LIVE_NO_AUDIENCE);

    if (result.notify.length > 0) {
      const name = `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim();
      this.notices?.started({ id: idLive, phase: input.phase }, result.notify, { idUser, name });
    }
    return {
      status: result.created ? 201 : 200,
      body: { id: idLive, seq: result.seq, applied: result.applied, notified: result.notify.length, audience: result.audience, viewers: result.viewers },
    };
  }

  // Cierra y deja los ids de los trabajos. Repetirla no cambia nada.
  async end(idUser: string, idLive: string, input: EndLiveInput) {
    const [, live] = await Promise.all([requireActiveUser(this.users, idUser), this.store.find(idLive)]);
    if (!live || live.createdBy !== idUser) throw notFound();
    const ended = await this.store.end(idLive, input.reason, input.workouts);
    // Descartado: sus fotos y notas no van a ningún trabajo.
    if (input.reason === 'discarded' && (ended || live.endReason === 'discarded')) {
      const keys = await this.store.takeFiles(idLive);
      if (keys.length > 0) await this.fileStore.deleteKeys(keys);
    }
    return { ended };
  }

  // Las que puedo ver ahora, también la mía.
  async list(idUser: string) {
    const [, lives] = await Promise.all([requireActiveUser(this.users, idUser), this.store.open(idUser)]);
    const views = await this.views(idUser, lives);
    return { data: views };
  }

  // Lo que pide quien mira, cada 2 segundos. El permiso se revisa cada vez. También anota que sigue mirando.
  async watch(idUser: string, idLive: string) {
    const [, live] = await Promise.all([requireActiveUser(this.users, idUser), this.store.find(idLive)]);
    if (!live) throw notFound();
    const mine = live.createdBy === idUser;
    const [horses, files] = await Promise.all([this.store.horses(idUser, [idLive], mine), this.store.files(idLive)]);
    const visible = horses.get(idLive) ?? [];
    if (!mine && visible.length === 0) throw notFound();
    if (!mine && liveStatus(live).status === 'live') await this.store.seen(idLive, idUser);
    return {
      live: liveView(live, visible, idUser),
      files: files.map((file) => ({ ...file, filename: this.fileStore.publicUrl(file.key) })),
      viewers: await this.store.viewers(idLive),
    };
  }

  private async views(idUser: string, lives: LiveRecord[]) {
    const isMine = (live: LiveRecord) => live.createdBy === idUser;
    const idsOf = (list: LiveRecord[]) => list.map((live) => live.id);
    const [mine, others] = await Promise.all([
      this.store.horses(idUser, idsOf(lives.filter(isMine)), true),
      this.store.horses(idUser, idsOf(lives.filter((live) => !isMine(live))), false),
    ]);
    return lives.map((live) => liveView(live, (isMine(live) ? mine : others).get(live.id) ?? [], idUser));
  }

  // Transmite quien cronometra el caballo: Owner o Trainer. Al encender, todos tienen que serlo. Ya en vivo, el caballo que se
  // perdió a la mitad se suelta y los demás siguen.
  private trainable(horses: LiveHorseInput[], levels: Map<string, string>, started: boolean): LiveHorseInput[] {
    const allowed = horses.filter((horse) => canCreateIn(levels.get(horse.idHorse) ?? null));
    if (allowed.length === horses.length || (started && allowed.length > 0)) return allowed;
    const level = levels.get(horses.find((horse) => !allowed.includes(horse))!.idHorse);
    if (level === undefined) throw new AppError('HORSE_NOT_FOUND', MESSAGES.HORSE_NOT_FOUND);
    if (isBlocked(level)) throw new AppError('ACCESS_BLOCKED', MESSAGES.ACCESS_BLOCKED);
    throw new AppError('FORBIDDEN', MESSAGES.FORBIDDEN);
  }
}
