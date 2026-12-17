import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertLedgerProject, createLedgerCatalog, createLedgerV2Api, createMockLedgerV2Provider } from '../server/ledger-catalog.js';
import { writeCatalogFixture, exampleDirective } from './ledger-fixtures.js';

test('source catalog is project-bound, rejects corrupt snapshots and unsafe manifest paths', async t => {
    assert.throws(() => assertLedgerProject('one', { projectId: '', demo: false }), { status: 503 });
    assert.throws(() => assertLedgerProject('two', { projectId: 'one' }), { status: 403 });
    assertLedgerProject('one', { projectId: 'one' });
    assertLedgerProject('demo', { projectId: '', demo: true });
    const dir = await mkdtemp(join(tmpdir(), 'ledger-catalog-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const catalog = createLedgerCatalog(dir);
    assert.deepEqual(await catalog.list(), { ready: false, latestVersionId: null, versions: [] });
    const manifest = await writeCatalogFixture(dir);
    assert.equal((await catalog.get(manifest.latestVersionId)).ledger.directives.length, 2);
    assert.equal(Object.hasOwn((await catalog.list()).versions[0], 'file'), false);
    await assert.rejects(catalog.get('../index'), { status: 404 });
    await writeFile(join(dir, manifest.versions[0].file), '{}');
    await assert.rejects(catalog.get(manifest.latestVersionId), /integrity/);
    manifest.versions[0].file = '../outside.json';
    await writeFile(join(dir, 'index.json'), JSON.stringify(manifest));
    await assert.rejects(catalog.list(), /paths/);
});

test('captured versions expose their capture time and sequence without relabeling dated-source history', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'ledger-capture-metadata-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const manifest = await writeCatalogFixture(dir);
    const captured = manifest.versions[0];
    Object.assign(captured, {
        label: 'v0001 · 2026-12-09 00:17:00 JST（取得）',
        date: '2026-12-09', filename: 'expert_directives_2026-12-09_001700.json',
        dateKind: 'captured', capturedAt: '2026-12-08T15:17:00.000Z', sequence: 1,
        sourceFilename: 'expert_directives.json', contentSha256: 'a'.repeat(64)
    });
    await writeFile(join(dir, 'index.json'), JSON.stringify(manifest));
    const catalog = createLedgerCatalog(dir);
    const listing = await catalog.list();
    const version = listing.versions[0];
    assert.equal(version.dateKind, 'captured');
    assert.equal(version.capturedAt, '2026-12-08T15:17:00.000Z');
    assert.equal(version.date, '2026-12-09', 'calendar date is Japan time, not the UTC day');
    assert.equal(version.sequence, 1);
    assert.equal(version.sourceFilename, 'expert_directives.json');
    assert.equal(version.filename, 'expert_directives_2026-12-09_001700.json');
    assert.equal(version.contentSha256, 'a'.repeat(64));
    assert.equal(Object.hasOwn(version, 'file'), false, 'internal snapshot paths stay private');
    assert.deepEqual((await catalog.get(captured.id)).version, version);
    assert.equal(Object.hasOwn(listing.versions[1], 'capturedAt'), false, 'legacy source dates are not presented as capture dates');

    for (const change of [
        { sequence: undefined }, { sequence: 0 }, { sequence: 1.5 },
        { capturedAt: undefined }, { capturedAt: 'not-a-date' },
        { date: '2026-12-08' }, { sourceFilename: '../expert_directives.json' },
        { sourceFilename: 'expert_directives.txt' }, { contentSha256: 'invalid' },
        { dateKind: undefined }
    ]) {
        const invalid = structuredClone(manifest);
        Object.assign(invalid.versions[0], change);
        await writeFile(join(dir, 'index.json'), JSON.stringify(invalid));
        await assert.rejects(catalog.list(), /metadata is invalid/, JSON.stringify(change));
    }
});

test('v2 API seam paginates validated provider data and scopes every lookup to the authorized project', async () => {
    const provider = createMockLedgerV2Provider({ directiveCount: 3 });
    let nextWorkspaceId = 0;
    const api = createLedgerV2Api({ provider, now: () => '2026-01-03T00:00:00.000Z', id: () => `workspace-fictional-00${++nextWorkspaceId}` });
    const list = await api.list('fictional-project-a', { limit: 1 });
    assert.equal(list.schemaVersion, 2);
    assert.equal(list.versions.length, 1);
    assert.deepEqual(list.authorizedSourceProjectIds, ['fictional-source-a', 'fictional-source-b']);
    assert.deepEqual(list.versions[0].sourceProjectIds, ['fictional-source-a', 'fictional-source-b']);
    assert.equal(list.versions[0].unclassifiedCount, 1);
    assert.ok(list.nextCursor);
    const next = await api.list('fictional-project-a', { limit: 1, cursor: list.nextCursor });
    assert.equal(next.versions[0].sequence, 1);
    assert.equal(next.nextCursor, null);
    assert.deepEqual(await api.list('unmapped-project'), { schemaVersion: 2, latestVersionId: null, versions: [], nextCursor: null });
    await assert.rejects(api.get('fictional-project-a', '../secret'), { status: 404 });
    await assert.rejects(api.diff('fictional-project-a', list.versions[0].id, 'lv2_aaaaaaaaaaaa_00000009_9999999999999999'), { status: 404 });
    await assert.rejects(api.get('fictional-project-a', list.versions[0].id, { limit: 1001 }), { status: 400 });
    await assert.rejects(api.list('fictional-project-a', { limit: 101 }), { status: 400 });
    await assert.rejects(api.list('fictional-project-a', { cursor: 'not a cursor' }), { status: 400 });
    const detail = await api.get('fictional-project-a', list.versions[0].id, { limit: 1 });
    assert.equal(detail.directives.length, 1);
    assert.equal(detail.directives[0].sourceProjectId, 'fictional-source-a');
    assert.equal(detail.directives[0].sourceProjectAttribution, 'source');
    assert.ok(detail.nextCursor);
    assert.equal(Object.hasOwn(detail.version, 'snapshotKey'), false);
    const page2 = await api.get('fictional-project-a', list.versions[0].id, { limit: 1, cursor: detail.nextCursor });
    assert.equal(page2.directives.length, 1);
    assert.ok(page2.nextCursor);
    const page3 = await api.get('fictional-project-a', list.versions[0].id, { limit: 1, cursor: page2.nextCursor });
    assert.equal(page3.directives.length, 1);
    assert.equal(page3.nextCursor, null);
    const inferred = await api.get('fictional-project-a', next.versions[0].id, { limit: 10, sourceProjectId: 'fictional-source-a' });
    assert.equal(inferred.directives[0].sourceProjectAttribution, 'inferred');
    assert.equal(inferred.directives.every(record => record.sourceProjectId === 'fictional-source-a'), true);
    const unclassified = await api.get('fictional-project-a', list.versions[0].id, { limit: 10, classification: 'unclassified' });
    assert.equal(unclassified.directives.length, 1);
    assert.equal(unclassified.directives[0].sourceProjectId, null);
    assert.equal(unclassified.directives[0].sourceProjectAttribution, 'unclassified');
    await assert.rejects(api.get('fictional-project-a', list.versions[0].id, { sourceProjectId: 'not-approved' }), { status: 404 });
    await assert.rejects(api.get('fictional-project-a', list.versions[0].id, { classification: 'unclassified', cursor: detail.nextCursor }), { status: 400 });
    assert.ok((await api.diff('fictional-project-a', next.versions[0].id, list.versions[0].id)).counts.added === 1);
    await assert.rejects(api.get('fictional-project-b', list.versions[0].id), { status: 404 });

    const state = { cores: [{ id: 'legacy-core' }], events: [{ id: 'legacy-event' }], ledgerBaseline: { versionId: 'legacy-v1' } };
    const preserved = structuredClone(state);
    const actor = { id: 'fictional-user', role: 'designer' };
    const first = await api.createWorkspace({ projectId: 'fictional-project-a', actor, state, sourceVersionId: list.versions[0].id, confirm: true, idempotencyKey: 'fictional-key-001' });
    const repeat = await api.createWorkspace({ projectId: 'fictional-project-a', actor, state, sourceVersionId: list.versions[0].id, confirm: true, idempotencyKey: 'fictional-key-001' });
    const sameVersion = await api.createWorkspace({ projectId: 'fictional-project-a', actor, state, sourceVersionId: list.versions[0].id, confirm: true, idempotencyKey: 'fictional-key-002' });
    const otherVersion = await api.createWorkspace({ projectId: 'fictional-project-a', actor, state, sourceVersionId: next.versions[0].id, confirm: true, idempotencyKey: 'fictional-key-003' });
    assert.equal(first.workspaceId, repeat.workspaceId);
    assert.equal(first.workspaceId, sameVersion.workspaceId);
    assert.notEqual(first.workspaceId, otherVersion.workspaceId);
    assert.equal(state.ledgerWorkspaces.length, 2);
    assert.deepEqual({ cores: state.cores, events: state.events, ledgerBaseline: state.ledgerBaseline }, preserved);
    await assert.rejects(api.createWorkspace({ projectId: 'fictional-project-a', actor, state, sourceVersionId: list.versions[0].id, confirm: false, idempotencyKey: 'fictional-key-004' }), { status: 400 });
    await assert.rejects(api.createWorkspace({ projectId: 'fictional-project-a', actor: { id: 'fixture-it', role: 'it' }, state, sourceVersionId: list.versions[0].id, confirm: true, idempotencyKey: 'fictional-key-005' }), { status: 403 });
});

test('v2 API detail paging returns every synthetic record at 517 and 1000 rows', async t => {
    for (const count of [517, 1000]) {
        const directives = Array.from({ length: count }, (_, index) => ({ id: `fixture-${String(index + 1).padStart(4, '0')}`, kind: 'fact', text: `架空の負荷試験指示 ${index + 1}`, scope: '架空の試験範囲', source: 'fixture', topics: ['容量試験'] }));
        const versionId = `lv2_${'1'.repeat(12)}_00000001_${'2'.repeat(16)}`;
        const version = { id: versionId, sequence: 1, capturedAt: '2026-01-01T00:00:00.000Z', sourceCommit: '3'.repeat(40), directiveCount: count, bytes: Buffer.byteLength(JSON.stringify({ directives })), contentSha256: '4'.repeat(64), sha256: '5'.repeat(64) };
        const provider = {
            async getProject(projectId) { return projectId === 'fixture-project' ? { latestVersionId: versionId, versions: [version] } : null; },
            async getVersion(projectId, id) { return projectId === 'fixture-project' && id === versionId ? { version, directives } : null; },
            async getDiff() { return null; }
        };
        const api = createLedgerV2Api({ provider });
        const pageSize = count === 1000 ? 1000 : 200;
        const heapBefore = process.memoryUsage().heapUsed;
        const started = performance.now();
        const received = [];
        let page = await api.get('fixture-project', versionId, { limit: pageSize });
        received.push(...page.directives);
        while (page.nextCursor) {
            page = await api.get('fixture-project', versionId, { limit: pageSize, cursor: page.nextCursor });
            received.push(...page.directives);
        }
        const elapsedMs = performance.now() - started;
        const heapDelta = process.memoryUsage().heapUsed - heapBefore;
        assert.equal(received.length, count);
        assert.equal(new Set(received.map(record => record.id)).size, count);
        assert.equal(received.at(-1).id, `fixture-${String(count).padStart(4, '0')}`);
        t.diagnostic(JSON.stringify({ count, elapsedMs: Number(elapsedMs.toFixed(2)), heapDeltaBytes: heapDelta, serializedBytes: Buffer.byteLength(JSON.stringify(received)), pages: Math.ceil(count / pageSize) }));
    }
});

test('HTTP dated browsing is automatic; final approval copy stays pinned while source catalog advances', { timeout: 30000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'ledger-api-'));
    const catalogDir = join(dir, 'catalog');
    const manifest = await writeCatalogFixture(catalogDir);
    const oldVersion = manifest.versions[1], latestVersion = manifest.versions[0];
    const port = 3318;
    const child = spawn(process.execPath, ['server/index.js'], { env: { ...process.env, NODE_ENV: 'test', ABKP_BIND_HOST: '127.0.0.1', LEDGER_V2_MOCK_PROVIDER: 'true', LEDGER_V2_MOCK_PROJECT_ID: 'demo', DEMO_MODE: 'true', DEMO_AUTH_BYPASS: 'false', DEMO_PASSWORD: 'test-password', PORT: String(port), DATA_DIR: join(dir, 'state'), LEDGER_CATALOG_DIR: catalogDir, LEDGER_PROJECT_ID: 'demo' }, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(async () => { child.kill(); if (child.exitCode === null) await new Promise(resolve => child.once('exit', resolve)); await rm(dir, { recursive: true, force: true }); });
    await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('server timeout')), 10000); child.stdout.on('data', bytes => { if (bytes.toString().includes('API ready')) { clearTimeout(timer); resolve(); } }); child.once('exit', () => { clearTimeout(timer); reject(new Error('server exited')); }); });
    const request = async (path, token, body) => { const response = await fetch(`http://127.0.0.1:${port}/api${path}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: response.status, data: await response.json() }; };
    assert.equal((await request('/ledger-versions')).status, 401);
    assert.equal((await request('/v2/ledger-versions')).status, 401);
    const tokens = {};
    for (const userId of ['author', 'reviewer', 'senior', 'it']) tokens[userId] = (await request('/login', null, { userId, password: 'test-password' })).data.token;
    const state = async () => (await request('/state', tokens.author)).data;
    const initial = await state();
    const listing = await request('/ledger-versions', tokens.author);
    assert.equal(listing.data.latestVersionId, latestVersion.id);
    assert.equal(listing.data.versions.length, 2);
    assert.equal((await request(`/ledger-versions/${oldVersion.id}`, tokens.author)).data.ledger.directives[0].text, '初版：周辺部品との干渉を確認する。');
    const v2Listing = await request('/v2/ledger-versions?limit=1', tokens.author);
    assert.equal(v2Listing.status, 200);
    assert.equal(v2Listing.data.schemaVersion, 2);
    assert.equal(v2Listing.data.versions.length, 1);
    assert.ok(v2Listing.data.nextCursor);
    const v2Page2 = await request(`/v2/ledger-versions?limit=1&cursor=${encodeURIComponent(v2Listing.data.nextCursor)}`, tokens.author);
    assert.equal(v2Page2.data.versions.length, 1);
    assert.equal((await request('/v2/ledger-versions?limit=101', tokens.author)).status, 400);
    const v2VersionId = v2Listing.data.versions[0].id;
    assert.equal((await request(`/v2/ledger-versions/${v2VersionId}?limit=1`, tokens.author)).data.directives.length, 1);
    const sourceFiltered = await request(`/v2/ledger-versions/${v2VersionId}?sourceProjectId=fictional-source-a`, tokens.author);
    assert.equal(sourceFiltered.status, 200);
    assert.equal(sourceFiltered.data.directives.length, 1);
    assert.equal(sourceFiltered.data.directives[0].sourceProjectAttribution, 'source');
    assert.equal((await request(`/v2/ledger-versions/${v2VersionId}?sourceProjectId=not-approved`, tokens.author)).status, 404);
    assert.equal((await request('/v2/ledger-diffs?fromVersionId=bad&toVersionId=bad', tokens.author)).status, 400);
    assert.equal((await request('/v2/ledger-diffs?fromVersionId=lv2_aaaaaaaaaaaa_00000009_9999999999999999&toVersionId=lv2_aaaaaaaaaaaa_00000010_9999999999999999', tokens.author)).status, 404);
    assert.deepEqual(await state(), initial, 'browsing must not import or change approval state');
    assert.equal((await request('/ledger-versions/missing', tokens.author)).status, 404);
    const send = async (actor, command, payload) => request('/commands', tokens[actor], { command, revision: (await state()).revision, payload });
    assert.equal((await send('it', 'finalize_ledger_version', { versionId: oldVersion.id, consent: true })).status, 403);
    assert.equal((await send('author', 'finalize_ledger_version', { versionId: oldVersion.id, consent: true, ledger: '{}' })).status, 400);
    // A legacy import with the same directive ID must neither block nor be overwritten.
    await send('author', 'import_directives', { ledger: JSON.stringify({ directives: [{ ...exampleDirective, text: '旧手動取込の内容' }] }), consent: true });
    const finalized = await send('author', 'finalize_ledger_version', { versionId: oldVersion.id, consent: true });
    assert.equal(finalized.status, 200);
    assert.equal(finalized.data.imported, 2);
    assert.equal((await state()).payload.cards.filter(card => card.directive?.id === 'dir-0001').length, 2);
    const pinned = (await state()).payload.ledgerBaseline;
    assert.equal(pinned.versionId, oldVersion.id);
    const revision = (await state()).revision;
    assert.equal((await send('author', 'finalize_ledger_version', { versionId: oldVersion.id, consent: true })).data.imported, 0);
    assert.equal((await state()).revision, revision);
    assert.equal((await send('author', 'finalize_ledger_version', { versionId: latestVersion.id, consent: true })).status, 409);
    const beforeSource = await readFile(join(catalogDir, oldVersion.file), 'utf8');
    const newManifest = await writeCatalogFixture(catalogDir, [
        { date: '2026-12-07', text: '初版：周辺部品との干渉を確認する。' },
        { date: '2026-12-08', text: '最新版：周辺部品と工具の操作空間を確認する。' },
        { date: '2026-12-09', text: '追加版：組付け手順も確認する。' }
    ]);
    assert.equal((await request('/ledger-versions', tokens.author)).data.latestVersionId, newManifest.latestVersionId);
    assert.deepEqual((await state()).payload.ledgerBaseline, pinned);
    const card = (await state()).payload.cards.find(item => item.id === pinned.cardIds[0]);
    assert.equal((await send('author', 'correct', { id: card.id, version: 1, text: '承認後の修正文。', scope: card.directive.scope, reason: '最終版で確認した修正' })).status, 200);
    const route = [{ type: 'review', label: '内容', assignees: ['author'] }, { type: 'review', label: 'カード', assignees: ['author'] }, { type: 'final', label: '最終', assignees: ['reviewer', 'senior'] }];
    assert.equal((await send('author', 'submit', { id: card.id, version: 2, route })).status, 200);
    for (const actor of ['author', 'author', 'reviewer', 'senior']) assert.equal((await send(actor, 'decide', { id: card.id, version: 2, decision: 'approve', importance: '重要', priority: 'P1', category: '主知識' })).status, 200);
    const final = await state();
    assert.equal(final.payload.cards.find(item => item.id === card.id).directive.text, '承認後の修正文。');
    assert.equal(final.payload.cores[0].snapshot.ledgerVersionId, oldVersion.id);
    assert.equal(final.payload.raw.find(raw => raw.id === card.rawId).versions.length, 1);
    const beforeWorkspace = structuredClone({ raw: final.payload.raw, cards: final.payload.cards, cores: final.payload.cores, events: final.payload.events, ledgerBaseline: final.payload.ledgerBaseline });
    const createWorkspace = (sourceVersionId, idempotencyKey) => request('/v2/ledger-workspaces', tokens.author, { sourceVersionId, confirm: true, idempotencyKey });
    const workspaceA = await createWorkspace(v2VersionId, 'fictional-confirm-key-01');
    assert.equal(workspaceA.status, 200);
    assert.equal(workspaceA.data.state, 'draft');
    assert.equal((await createWorkspace(v2VersionId, 'fictional-confirm-key-01')).data.workspaceId, workspaceA.data.workspaceId);
    assert.equal((await createWorkspace(v2VersionId, 'fictional-confirm-key-02')).data.workspaceId, workspaceA.data.workspaceId);
    const workspaceB = await createWorkspace(v2Page2.data.versions[0].id, 'fictional-confirm-key-03');
    assert.notEqual(workspaceB.data.workspaceId, workspaceA.data.workspaceId);
    assert.equal((await request('/state', tokens.author)).data.payload.ledgerWorkspaces.length, 2);
    const afterWorkspace = await state();
    assert.deepEqual({ raw: afterWorkspace.payload.raw, cards: afterWorkspace.payload.cards, cores: afterWorkspace.payload.cores, events: afterWorkspace.payload.events, ledgerBaseline: afterWorkspace.payload.ledgerBaseline }, beforeWorkspace);
    assert.equal((await request('/v2/ledger-workspaces', tokens.it, { sourceVersionId: v2VersionId, confirm: true, idempotencyKey: 'fictional-confirm-key-04' })).status, 403);
    assert.equal((await request('/v2/ledger-workspaces', tokens.author, { sourceVersionId: v2VersionId, confirm: false, idempotencyKey: 'fictional-confirm-key-05' })).status, 400);
    assert.equal(await readFile(join(catalogDir, oldVersion.file), 'utf8'), beforeSource, 'approvals never modify the fetched historical file');
});
