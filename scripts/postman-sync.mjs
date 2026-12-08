// Publica en Postman la colección del repositorio, para no reimportarla a mano (como api_eauction_v2).
// Solo escribe en la colección y el entorno con estos nombres exactos; no toca «Equitime Chronometer» (la del API actual)
// ni los entornos de eAuction. Con --dry-run no escribe nada.
import { readFileSync } from 'node:fs';

const API = 'https://api.getpostman.com';
const COLLECTION_NAME = 'Equitime Chronometer API 2.0';
const ENVIRONMENT_NAME = 'Equitime Chronometer Local';
const WORKSPACE_NAME = 'eAuction_v2';

const dryRun = process.argv.includes('--dry-run');
const key = process.env.POSTMAN_API_KEY;
if (!key) throw new Error('Missing POSTMAN_API_KEY in .env');

async function api(path, options = {}) {
  const response = await fetch(`${API}${path}`, {
    ...options,
    headers: { 'X-Api-Key': key, 'Content-Type': 'application/json' },
  });
  if (!response.ok) throw new Error(`Postman ${options.method ?? 'GET'} ${path} failed: ${response.status}`);
  return response.json();
}

function onlyMatch(items, name) {
  const matches = items.filter((item) => item.name === name);
  if (matches.length > 1) throw new Error(`More than one "${name}" found. Nothing was changed.`);
  return matches[0] ?? null;
}

const collection = JSON.parse(
  readFileSync(new URL('../postman/equitime-chronometer-api-v2.postman_collection.json', import.meta.url), 'utf8'),
);
if (collection.info.name !== COLLECTION_NAME) throw new Error('Unexpected collection name in the repository file');

const { workspaces } = await api('/workspaces');
const workspace = onlyMatch(workspaces, WORKSPACE_NAME);
if (!workspace) throw new Error(`Workspace "${WORKSPACE_NAME}" not found`);

const { collections } = await api('/collections');
const { environments } = await api('/environments');
const remoteCollection = onlyMatch(collections, COLLECTION_NAME);
const remoteEnvironment = onlyMatch(environments, ENVIRONMENT_NAME);

console.log(`Workspace: ${WORKSPACE_NAME}`);
console.log(`Collection "${COLLECTION_NAME}": ${remoteCollection ? 'update' : 'create'} (${collection.item.length} requests)`);
console.log(`Environment "${ENVIRONMENT_NAME}": ${remoteEnvironment ? 'keep' : 'create'}`);
if (dryRun) process.exit(0);

if (remoteCollection) {
  await api(`/collections/${remoteCollection.uid}`, { method: 'PUT', body: JSON.stringify({ collection }) });
} else {
  await api(`/collections?workspace=${workspace.id}`, { method: 'POST', body: JSON.stringify({ collection }) });
}

// El entorno se crea una sola vez: si ya existe, se respeta lo que el usuario tenga en él.
if (!remoteEnvironment) {
  const password = process.env.POSTMAN_QA_PASSWORD;
  if (!password) throw new Error('Missing POSTMAN_QA_PASSWORD in .env');
  await api(`/environments?workspace=${workspace.id}`, {
    method: 'POST',
    body: JSON.stringify({
      environment: {
        name: ENVIRONMENT_NAME,
        values: [
          { key: 'baseUrl', value: 'http://127.0.0.1:4400', type: 'default', enabled: true },
          { key: 'password', value: password, type: 'secret', enabled: true },
          { key: 'deviceId', value: 'postman-device-1', type: 'default', enabled: true },
        ],
      },
    }),
  });
}

console.log('Postman updated');
