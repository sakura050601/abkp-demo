import { basename, dirname, resolve, sep } from 'node:path';

const safeId = value => typeof value === 'string' && /^[A-Za-z0-9._-]{1,120}$/.test(value);
const overlaps = (left, right) => left === right || left.startsWith(`${right}${sep}`) || right.startsWith(`${left}${sep}`);

/** Build a fail-closed env overlay for an existing immutable local-preview catalog. */
export function createExistingCatalogLaunchConfig({ catalogPath, stateDirectory, internalProjectId, sourceMappings, modelEnv, port = 3007 }) {
    const catalog = resolve(catalogPath || '');
    const previewMetadataDirectory = dirname(catalog);
    const snapshotsDirectory = dirname(previewMetadataDirectory);
    const state = resolve(stateDirectory || '');
    if (!catalogPath || basename(catalog) !== 'catalog.json' || basename(previewMetadataDirectory) !== '.local-preview') {
        throw new Error('Existing preview catalog must be the catalog.json file inside snapshots/.local-preview.');
    }
    if (!stateDirectory || !safeId(internalProjectId) || !Array.isArray(sourceMappings) || !sourceMappings.length
        || sourceMappings.some(sourceId => !safeId(sourceId)) || new Set(sourceMappings).size !== sourceMappings.length) {
        throw new Error('Explicit state directory, internal project ID, and unique source project mappings are required.');
    }
    if (overlaps(state, snapshotsDirectory) || overlaps(state, catalog)) throw new Error('Persistent application state must be separate from immutable catalog snapshots.');
    const localOllama = modelEnv?.AGENT_MODEL_URL === 'http://127.0.0.1:11434/v1'
        && typeof modelEnv?.AGENT_MODEL === 'string' && modelEnv.AGENT_MODEL.trim().length <= 200
        && !/[\u0000-\u001f\u007f]/.test(modelEnv.AGENT_MODEL) && modelEnv?.AGENT_API_KEY === '';
    if (!localOllama || !Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Existing-catalog preview requires the selected local Ollama model and a valid local port.');
    const sourceToInternalProject = sourceMappings.map(sourceProjectId => ({ sourceProjectId, internalProjectId }));
    return {
        catalogPath: catalog, snapshotsDirectory, stateDirectory: state,
        env: {
            ABKP_LOCAL_LEDGER_PREVIEW: 'true', ABKP_LOCAL_V2_PREVIEW: 'false', ABKP_BIND_HOST: '127.0.0.1',
            DEPLOYMENT_PROVIDER: 'local-preview', DEMO_PROJECT_ID: internalProjectId,
            DATA_DIR: state, LEDGER_LOCAL_PREVIEW_CATALOG: catalog,
            LEDGER_LOCAL_PREVIEW_SNAPSHOTS_DIR: snapshotsDirectory,
            LEDGER_LOCAL_PREVIEW_PROJECT_MAP: JSON.stringify(sourceToInternalProject),
            PORT: String(port), CLIENT_ORIGIN: `http://127.0.0.1:${port}`,
            AGENT_PROVIDER: 'ollama', AGENT_MODEL_URL: modelEnv.AGENT_MODEL_URL,
            AGENT_MODEL: modelEnv.AGENT_MODEL, AGENT_API_KEY: ''
        }
    };
}
