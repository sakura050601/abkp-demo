import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertLedgerProject, createLedgerCatalog } from '../server/ledger-catalog.js';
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

test('HTTP dated browsing is automatic; final approval copy stays pinned while source catalog advances', { timeout: 30000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'ledger-api-'));
    const catalogDir = join(dir, 'catalog');
    const manifest = await writeCatalogFixture(catalogDir);
    const oldVersion = manifest.versions[1], latestVersion = manifest.versions[0];
    const port = 3318;
    const child = spawn(process.execPath, ['server/index.js'], { env: { ...process.env, NODE_ENV: 'test', DEMO_MODE: 'true', DEMO_AUTH_BYPASS: 'false', DEMO_PASSWORD: 'test-password', PORT: String(port), DATA_DIR: join(dir, 'state'), LEDGER_CATALOG_DIR: catalogDir, LEDGER_PROJECT_ID: 'demo' }, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(async () => { child.kill(); if (child.exitCode === null) await new Promise(resolve => child.once('exit', resolve)); await rm(dir, { recursive: true, force: true }); });
    await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('server timeout')), 10000); child.stdout.on('data', bytes => { if (bytes.toString().includes('API ready')) { clearTimeout(timer); resolve(); } }); child.once('exit', () => { clearTimeout(timer); reject(new Error('server exited')); }); });
    const request = async (path, token, body) => { const response = await fetch(`http://127.0.0.1:${port}/api${path}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: response.status, data: await response.json() }; };
    assert.equal((await request('/ledger-versions')).status, 401);
    const tokens = {};
    for (const userId of ['author', 'reviewer', 'senior', 'it']) tokens[userId] = (await request('/login', null, { userId, password: 'test-password' })).data.token;
    const state = async () => (await request('/state', tokens.author)).data;
    const initial = await state();
    const listing = await request('/ledger-versions', tokens.author);
    assert.equal(listing.data.latestVersionId, latestVersion.id);
    assert.equal(listing.data.versions.length, 2);
    assert.equal((await request(`/ledger-versions/${oldVersion.id}`, tokens.author)).data.ledger.directives[0].text, '初版：周辺部品との干渉を確認する。');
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
    assert.equal(await readFile(join(catalogDir, oldVersion.file), 'utf8'), beforeSource, 'approvals never modify the fetched historical file');
});
