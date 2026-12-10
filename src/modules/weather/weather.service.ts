import { AppError } from '../../core/errors.js';
import { requireActiveUser } from '../../shared/activeUser.js';
import { MESSAGES } from '../../shared/messages.js';
import { WeatherUnavailable, type WeatherData, type WeatherProvider } from '../../shared/weather.js';
import type { AuthRepository } from '../auth/auth.repository.js';
import type { WeatherQuery } from './weather.schema.js';

// El clima del cronómetro (07-CLIMA), como eAuction 2.0. Lo pide cualquier cuenta activa con sesión: eAuction lo ata al
// permiso de grupo VIEWCHRONOMETER, y eWorkout no tiene grupos (cronometrar sin caballo lo puede hacer cualquiera). Sin
// llave o si el servicio falla, 503: la app dice «Clima no disponible por ahora» y el cronómetro sigue igual.
export class WeatherService {
  constructor(
    private readonly provider: WeatherProvider,
    private readonly users: AuthRepository,
  ) {}

  async current(idUser: string, query: WeatherQuery): Promise<WeatherData> {
    await requireActiveUser(this.users, idUser);
    if (!this.provider.enabled) throw new AppError('WEATHER_UNAVAILABLE', MESSAGES.WEATHER_UNAVAILABLE);
    try {
      return await this.provider.current(query.lat, query.lon);
    } catch (error) {
      if (error instanceof WeatherUnavailable) throw new AppError('WEATHER_UNAVAILABLE', MESSAGES.WEATHER_UNAVAILABLE);
      throw error;
    }
  }
}
