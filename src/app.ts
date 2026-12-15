import express, { type Express } from 'express';
import helmet from 'helmet';
import type { Logger } from 'pino';
import type { Config } from './core/config.js';
import type { Db } from './core/db.js';
import { authenticate } from './middleware/authenticate.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { requestId } from './middleware/requestId.js';
import { AuthRepository } from './modules/auth/auth.repository.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import { AuthService } from './modules/auth/auth.service.js';
import { fileRoutes, horseFileRoutes, workoutFileRoutes } from './modules/files/files.routes.js';
import { FilesService } from './modules/files/files.service.js';
import { helpRoutes } from './modules/help/help.routes.js';
import { healthRoutes } from './modules/health/health.routes.js';
import { HorsesRepository } from './modules/horses/horses.repository.js';
import { horseRoutes, shareLinkRoutes, syncRoutes } from './modules/horses/horses.routes.js';
import { HorsesService } from './modules/horses/horses.service.js';
import { LiveNotices } from './modules/live/live.notices.js';
import { LiveRepository } from './modules/live/live.repository.js';
import { liveRoutes } from './modules/live/live.routes.js';
import { LiveService } from './modules/live/live.service.js';
import { WorkoutsRepository } from './modules/workouts/workouts.repository.js';
import { workoutRoutes, workoutShareRoutes } from './modules/workouts/workouts.routes.js';
import { WorkoutNotices } from './modules/workouts/workouts.notices.js';
import { FirebasePush, type PushSender } from './shared/push.js';
import { WorkoutsService } from './modules/workouts/workouts.service.js';
import { MeRepository } from './modules/me/me.repository.js';
import { NotificationsRepository } from './modules/notifications/notifications.repository.js';
import { notificationRoutes } from './modules/notifications/notifications.routes.js';
import { NotificationsService } from './modules/notifications/notifications.service.js';
import { meRoutes } from './modules/me/me.routes.js';
import { publicRoutes } from './modules/public/public.routes.js';
import { MeService } from './modules/me/me.service.js';
import { AccessLog } from './shared/accessLog.js';
import {
  AttemptLimiter,
  EMAIL_CODE_IP_RULES,
  LOGIN_RULES,
  PASSWORD_CHECK_RULES,
  REGISTER_RULES,
  RESET_EMAIL_RULES,
  RESET_IP_RULES,
  SUPPORT_RULES,
} from './shared/attemptLimiter.js';
import { EmailCodes } from './shared/emailCodes.js';
import { SpacesFileStore, type FileStore } from './shared/fileStorage.js';
import { GeoLocation } from './shared/geoLocation.js';
import { Mailer } from './shared/mail.js';
import { PushTokens } from './shared/pushTokens.js';
import { RefreshTokens } from './shared/refreshTokens.js';
import { Sessions } from './shared/sessions.js';
import { Tokens } from './shared/tokens.js';
import { VersionPolicy } from './shared/versionPolicy.js';
import { OpenWeatherProvider, type WeatherProvider } from './shared/weather.js';
import { weatherRoutes } from './modules/weather/weather.routes.js';
import { WeatherService } from './modules/weather/weather.service.js';

// El código de 6 cifras viaja en la respuesta (`devCode`) solo fuera de producción (Luis, 7-Dic-2026).
export function exposesDevCode(env: Config['env']): boolean {
  return env !== 'production';
}

// `mailer`, `fileStore` y `push` se inyectan en las pruebas para ver qué se habría enviado o subido.
export type AppDependencies = {
  logger: Logger;
  db: Db;
  config: Config;
  mailer?: Mailer;
  fileStore?: FileStore;
  push?: PushSender;
  weather?: WeatherProvider;
};

export function createApp({
  logger,
  db,
  config,
  mailer: customMailer,
  fileStore: customFileStore,
  push: customPush,
  weather,
}: AppDependencies): Express {
  const app = express();

  app.disable('x-powered-by');
  // Solo nginx, en el mismo servidor, puede indicar la IP real del cliente.
  app.set('trust proxy', 'loopback');
  app.use(requestId);
  app.use(helmet());
  // Los archivos no pasarán por aquí: irán directo a Spaces.
  app.use(express.json({ limit: '1mb' }));

  const mailer = customMailer ?? new Mailer(config.mail, logger);
  const repository = new AuthRepository(db);
  const sessions = new Sessions(db, logger);
  const tokens = new Tokens(config.jwt.secret, config.jwt.ttlSeconds);
  const refreshTokens = new RefreshTokens(db, config.jwt.refreshTtlDays);
  const pushTokens = new PushTokens(db);

  const authService = new AuthService(
    repository,
    new VersionPolicy(db, logger),
    sessions,
    tokens,
    refreshTokens,
    new EmailCodes(db, config.emailCodeSecret),
    {
      login: new AttemptLimiter(LOGIN_RULES),
      register: new AttemptLimiter(REGISTER_RULES),
      resetIp: new AttemptLimiter(RESET_IP_RULES),
      resetEmail: new AttemptLimiter(RESET_EMAIL_RULES),
      emailCodeIp: new AttemptLimiter(EMAIL_CODE_IP_RULES),
    },
    mailer,
    pushTokens,
    logger,
    exposesDevCode(config.env),
  );
  const accessLog = new AccessLog(db, new GeoLocation(config.geo.apiKey, logger), logger, config.accessLogEnabled, config.geo.testIp);

  // nginx recibe `/v2/...` y lo entrega sin ese prefijo, como en eAuction 2.0.
  app.use('/health', healthRoutes);
  // La ayuda «?» de cada pantalla, pública como en el API 1 (06-AYUDA, 9-Dic-2026).
  app.use('/help', helpRoutes(db, config.helpVideosBaseUrl));
  app.use('/auth', authRoutes({ service: authService, repository, accessLog, mailer, logger }));

  // Las rutas con sesión (02-MAS en adelante).
  const requireAuth = authenticate(tokens, sessions, logger);
  // Spaces con la llave propia del API 2.0 (360 de archivos, 9-Dic); sin llave, las subidas responden 503.
  const fileStore = customFileStore ?? new SpacesFileStore(config.spaces, logger);
  const meRepository = new MeRepository(db);
  const meService = new MeService(
    repository,
    meRepository,
    refreshTokens,
    { password: new AttemptLimiter(PASSWORD_CHECK_RULES), support: new AttemptLimiter(SUPPORT_RULES) },
    mailer,
    logger,
    { store: fileStore, mediaOrigin: config.spaces.publicOrigin, uploadPrefix: config.files.uploadPrefix, secret: config.jwt.secret },
    Date.now,
    pushTokens,
  );
  app.use('/me', meRoutes({ requireAuth, service: meService, sessions, accessLog }));

  // Caballos y la base de la sincronización (03-CABALLOS); Trabajos (04-TRABAJOS) suma su fuente a /sync/changes.
  // Los avisos al crear (4.2) y la llave de los enlaces (4.7), con la del JWT, como los archivos (FilesService).
  const workoutsRepository = new WorkoutsRepository(db);
  const push = customPush ?? new FirebasePush(config.push, logger);
  const workoutNotices = new WorkoutNotices(workoutsRepository, push, logger);
  const workoutsService = new WorkoutsService(repository, workoutsRepository, {
    notices: workoutNotices,
    shareSecret: config.jwt.secret,
    publicBaseUrl: config.publicBaseUrl,
    mediaOrigin: config.spaces.publicOrigin,
  });
  const horsesRepository = new HorsesRepository(db);
  const horses = {
    requireAuth,
    service: new HorsesService(repository, horsesRepository, config.publicBaseUrl, Date.now, [workoutsService]),
  };
  // La transmisión en vivo (09-EN_VIVO).
  const liveRepository = new LiveRepository(db);
  // Las subidas y sus destinos: la foto del perfil, la del caballo, los archivos del trabajo y los de la transmisión.
  const files = new FilesService(fileStore, repository, meRepository, horsesRepository, workoutsRepository, liveRepository, config.jwt.secret, config.files.uploadPrefix);
  app.use('/files', fileRoutes(requireAuth, files));
  app.use('/workouts', workoutFileRoutes(requireAuth, files));
  app.use('/horses', horseFileRoutes(requireAuth, files));
  app.use('/workouts', workoutRoutes({ requireAuth, service: workoutsService }));
  app.use('/horses', horseRoutes(horses));
  app.use('/live', liveRoutes(requireAuth, new LiveService(repository, liveRepository, fileStore, new LiveNotices(workoutsRepository, push, logger))));
  app.use('/share-links/workout', workoutShareRoutes(workoutsService, requireAuth));
  app.use('/share-links', shareLinkRoutes(horses));
  app.use('/sync', syncRoutes(horses));
  // El clima del cronómetro (07-CLIMA), como eAuction 2.0: la llave solo aquí.
  app.use('/weather', weatherRoutes(requireAuth, new WeatherService(weather ?? new OpenWeatherProvider(config.weather.apiKey, logger), repository)));
  // La bandeja de avisos (08-AVISOS), el centro de eAuction 2.0.
  app.use('/notifications', notificationRoutes(requireAuth, new NotificationsService(new NotificationsRepository(db), repository)));
  // La portada, la privacidad, los términos, cómo borrar la cuenta (Luis, 8-Dic-2026), el enlace de un trabajo (13-Dic) y el de un caballo (14-Dic), como eAuction.
  app.use(publicRoutes(config.publicBaseUrl, { shares: workoutsService, horses: horses.service, mediaOrigin: config.spaces.publicOrigin }));

  app.use(notFoundHandler);
  app.use(errorHandler(logger));

  return app;
}
