import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { optionsFrom } from '../scripts/start-local-preview.mjs';
import { createExistingCatalogLaunchConfig } from '../scripts/local-preview-launch.mjs';
import { initializeLocalPreview } from '../scripts/ledger-local-preview.mjs';
import { createLocalLedgerPreviewApi, createLocalLedgerPreviewProvider } from '../server/ledger-catalog.js';

const item = (id, index, scopeLength = 620) => ({
    id, kind: index % 2 ? 'future-fixture-kind' : 'require', text: `synthetic long fixture ${id}`,
    scope: `synthetic-scope-${'x'.repeat(scopeLength)}`, source: 'synthetic-only', topics: ['fixture'],
    project_id: index % 2 ? 'fictional-source-b' : 'fictional-source-a', source_extension: { fixtureIndex: index }
});

test('launcher requires explicit local Ollama, state, internal project and source mapping for existing catalog mode', () => {
    const args = ['--ollama', 'qwen2.5:3b', '--local-preview-catalog', 'snapshots/.local-preview/catalog.json', '--state-dir', '/tmp/abkp-state',
        '--internal-project', 'fictional-internal', '--source-map', 'fictional-source-a=fictional-internal', '--source-map', 'fictional-source-b=fictional-internal'];
    const options = optionsFrom(args);
    assert.equal(options.mode, 'ollama');
    assert.equal(options.internalProjectId, 'fictional-internal');
    assert.deepEqual(options.sourceMappings, [['fictional-source-a', 'fictional-internal'], ['fictional-source-b', 'fictional-internal']]);
    assert.throws(() => optionsFrom(['--local-preview-catalog', 'x/catalog.json', '--state-dir', '/tmp/state', '--internal-project', 'fictional-internal']), /--ollama/);
    assert.throws(() => optionsFrom([...args.slice(0, -2), '--source-map', 'fictional-source-a=other']), /SOURCE=INTERNAL/);
});

test('existing-catalog launcher config stays loopback, maps source IDs explicitly, and separates persistent state', () => {
    const config = createExistingCatalogLaunchConfig({
        catalogPath: '/tmp/fictional/snapshots/.local-preview/catalog.json', stateDirectory: '/tmp/fictional-state',
        internalProjectId: 'fictional-internal', sourceMappings: ['fictional-source-a', 'fictional-source-b'],
        modelEnv: { AGENT_MODEL_URL: 'http://127.0.0.1:11434/v1', AGENT_MODEL: 'qwen2.5:3b', AGENT_API_KEY: '' }, port: 3007
    });
    assert.equal(config.snapshotsDirectory, '/tmp/fictional/snapshots');
    assert.equal(config.env.DEPLOYMENT_PROVIDER, 'local-preview');
    assert.equal(config.env.ABKP_BIND_HOST, '127.0.0.1');
    assert.equal(config.env.AGENT_PROVIDER, 'ollama');
    assert.equal(config.env.DATA_DIR, '/tmp/fictional-state');
    assert.deepEqual(JSON.parse(config.env.LEDGER_LOCAL_PREVIEW_PROJECT_MAP), [
        { sourceProjectId: 'fictional-source-a', internalProjectId: 'fictional-internal' },
        { sourceProjectId: 'fictional-source-b', internalProjectId: 'fictional-internal' }
    ]);
    assert.throws(() => createExistingCatalogLaunchConfig({
        catalogPath: '/tmp/fictional/snapshots/.local-preview/catalog.json', stateDirectory: '/tmp/fictional/snapshots/app',
        internalProjectId: 'fictional-internal', sourceMappings: ['fictional-source-a'],
        modelEnv: { AGENT_MODEL_URL: 'http://example.invalid/v1', AGENT_MODEL: 'remote', AGENT_API_KEY: '' }
    }), /separate|local Ollama/);
});

test('existing local-preview catalog launches 517 and 1000-record versions with long scopes and source project mapping intact', async t => {
    const root = await mkdtemp(join(tmpdir(), 'abkp-launch-catalog-fixture-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const snapshots = join(root, 'resources', 'ledgers', 'snapshots'); await mkdir(snapshots, { recursive: true });
    const historical = { directives: Array.from({ length: 517 }, (_, index) => item(`fixture-old-${String(index).padStart(4, '0')}`, index)) };
    const latest = { directives: Array.from({ length: 1000 }, (_, index) => item(`fixture-new-${String(index).padStart(4, '0')}`, index)) };
    const historyPath = join(snapshots, 'expert_directives_historical.json'), latestPath = join(snapshots, 'expert_directives_20261220_01.json');
    const historyBytes = Buffer.from(JSON.stringify(historical)), latestBytes = Buffer.from(JSON.stringify(latest));
    await writeFile(historyPath, historyBytes, { flag: 'wx' }); await writeFile(latestPath, latestBytes, { flag: 'wx' });
    const initialized = await initializeLocalPreview({ repoRoot: root, requireIgnoredCatalog: false, now: () => '2026-12-20T04:00:00.000Z' });
    const catalogPath = join(snapshots, '.local-preview', 'catalog.json');
    const stateDirectory = join(root, 'persistent-app-state');
    const config = createExistingCatalogLaunchConfig({ catalogPath, stateDirectory, internalProjectId: 'fictional-internal',
        sourceMappings: ['fictional-source-a', 'fictional-source-b'], modelEnv: { AGENT_MODEL_URL: 'http://127.0.0.1:11434/v1', AGENT_MODEL: 'qwen2.5:3b', AGENT_API_KEY: '' } });
    const provider = createLocalLedgerPreviewProvider({ catalogPath: config.catalogPath, snapshotsDirectory: config.snapshotsDirectory,
        internalProjectId: 'fictional-internal', sourceToInternalProject: JSON.parse(config.env.LEDGER_LOCAL_PREVIEW_PROJECT_MAP) });
    const api = createLocalLedgerPreviewApi({ provider });
    const list = await api.list('fictional-internal');
    assert.equal(list.latestVersionId, initialized.catalog.latestVersionId);
    assert.equal(list.versions.length, 2);
    assert.equal(list.versions.find(version => version.id === list.latestVersionId).directiveCount, 1000);
    const all = await api.get('fictional-internal', list.latestVersionId, { limit: 1000 });
    assert.equal(all.directives.length, 1000);
    assert.ok(all.directives.every(record => record.scope.length > 500 && record.sourceProjectId && record.sourceProjectAttribution === 'source'));
    assert.equal((await api.get('fictional-internal', list.latestVersionId, { sourceProjectId: 'fictional-source-a', limit: 1000 })).directives.length, 500);
    assert.deepEqual(await readFile(historyPath), historyBytes);
    assert.deepEqual(await readFile(latestPath), latestBytes);
    await assert.rejects(readFile(join(stateDirectory, 'state.json')), { code: 'ENOENT' }, 'building a launch config does not create or mutate app state');
});
