# echronometer-api-v2

API 2.0 de eWorkout (Equitime Chronometer).

```bash
source scripts/env.sh
npm install
cp .env.example .env    # completar con una base de copia: fuera de producción se rechaza `echronometer`
npm run dev
```

Comprobar: `curl http://127.0.0.1:4400/health`. En el servidor, nginx lo publica como `/v2/health`.

Reglas de trabajo en [CLAUDE.md](CLAUDE.md).
