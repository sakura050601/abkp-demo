import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareLocalLedgerData } from '../scripts/local-preview-data.mjs';
import { createLedgerCatalog } from '../server/ledger-catalog.js';
import { MAX_LEDGER_BYTES } from '../shared/directives.js';
import { buildKnowledgeGraph, projectGraph } from '../client/src/knowledgeGraphModel.js';
import { exampleDirective, syntheticDirectives, writeCatalogFixture } from './ledger-fixtures.js';

const localNow = () => new Date('2026-12-08T22:17:00.000Z');
const oneLedger = text => ({ directives: [{ ...exampleDirective, text }] });

async function fixtureRoot(t, ledger = oneLedger('既存のローカル台帳を読み込む。')) {
    const root = await mkdtemp(join(tmpdir(), 'abkp-preview-input-test-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'docs'), { recursive: true });
    await mkdir(join(root, '.data'), { recursive: true });
    await writeFile(join(root, 'docs/expert_directives.json'), Buffer.isBuffer(ledger) ? ledger : JSON.stringify(ledger, null, 2));
    await writeFile(join(root, '.data/state.json'), '{"doNotChange":"existing project data"}');
    return root;
}

async function prepare(t, root, options) {
    const prepared = await prepareLocalLedgerData(root, options);
    t.after(() => rm(prepared.directory, { recursive: true, force: true }));
    return prepared;
}

async function stateFor(prepared) {
    return JSON.parse(await readFile(join(prepared.directory, 'state.json'), 'utf8'));
}

test('default preview loads every fictional fixture record into an isolated working copy', async t => {
    const original = { directives: syntheticDirectives(12) };
    const originalBytes = Buffer.from(JSON.stringify(original, null, 2));
    const root = await fixtureRoot(t, originalBytes);
    const existingState = await readFile(join(root, '.data/state.json'));

    const prepared = await prepare(t, root, { now: localNow });
    assert.notEqual(prepared.directory, root);
    assert.equal(prepared.directiveCount, 12);
    assert.equal(prepared.versionCount, 1, 'a single source file must not manufacture historical versions');
    assert.ok(prepared.sourceLabel.includes(join(root, 'docs/expert_directives.json')));

    const catalog = createLedgerCatalog(prepared.catalogDir);
    const listing = await catalog.list();
    assert.equal(listing.versions.length, 1);
    const snapshot = await catalog.get(listing.latestVersionId);
    assert.deepEqual(snapshot.ledger, original, 'all directive IDs, full texts, and source metadata survive');
    assert.equal(snapshot.version.date, '2026-12-09', 'local capture metadata uses the Japan date');
    const manifest = JSON.parse(await readFile(join(prepared.catalogDir, 'index.json'), 'utf8'));
    assert.deepEqual(await readFile(join(prepared.catalogDir, manifest.versions[0].file)), originalBytes, 'snapshot keeps exact input bytes');

    const { revision, payload } = await stateFor(prepared);
    assert.equal(revision, 0);
    assert.equal(payload.cards.length, 12);
    assert.equal(payload.raw.length, 12);
    assert.deepEqual(new Map(payload.cards.map(card => [card.directive.id, card.directive])), new Map(original.directives.map(directive => [directive.id, directive])));
    assert.deepEqual(payload.cores, [], 'preview must not invent approved knowledge');
    assert.ok(payload.cards.every(card => card.status === 'draft' && card.route.length === 0));
    assert.equal(payload.ledgerBaseline.versionId, listing.latestVersionId);
    const graph = buildKnowledgeGraph(payload.cards);
    assert.equal(graph.cards.length, 12);
    assert.equal(prepared.keywordCount, graph.keywords.length);
    assert.equal(projectGraph(graph).nodes.length, Math.min(100, graph.keywords.length), 'overview rendering has a fixed upper bound');

    assert.deepEqual(await readFile(join(root, 'docs/expert_directives.json')), originalBytes);
    assert.deepEqual(await readFile(join(root, '.data/state.json')), existingState);
});

test('an explicit local JSON path selects that complete file instead of the default or synchronized catalog', async t => {
    const root = await fixtureRoot(t);
    const catalogDir = join(root, 'resources/ledgers');
    await writeCatalogFixture(catalogDir);
    await mkdir(join(root, 'my inputs'), { recursive: true });
    const selected = oneLedger('明示的に選択した台帳の原文。');
    const bytes = Buffer.from(`\uFEFF${JSON.stringify(selected, null, 4)}\n`);
    const path = join(root, 'my inputs/custom-ledger.json');
    await writeFile(path, bytes);
    const prepared = await prepare(t, root, { ledgerPath: 'my inputs/custom-ledger.json', now: localNow });
    assert.equal(prepared.directiveCount, 1);
    assert.equal(prepared.versionCount, 1);
    assert.ok(prepared.sourceLabel.includes(path));
    const catalog = createLedgerCatalog(prepared.catalogDir);
    const list = await catalog.list();
    assert.deepEqual((await catalog.get(list.latestVersionId)).ledger, selected);
    assert.deepEqual(await readFile(path), bytes, 'read does not normalize or overwrite the selected file');
});

test('default synchronized catalog takes priority, preserves all snapshots, and pins only its latest version in preview state', async t => {
    const root = await fixtureRoot(t);
    const sourceDir = join(root, 'resources/ledgers');
    const sourceManifest = await writeCatalogFixture(sourceDir);
    // The catalog pointer, rather than array position, chooses the working copy.
    sourceManifest.latestVersionId = sourceManifest.versions.at(-1).id;
    await writeFile(join(sourceDir, 'index.json'), JSON.stringify(sourceManifest));
    const sourceIndex = await readFile(join(sourceDir, 'index.json'));
    const sourceSnapshots = new Map(await Promise.all(sourceManifest.versions.map(async version => [version.file, await readFile(join(sourceDir, version.file))])));
    const stateBefore = await readFile(join(root, '.data/state.json'));
    const prepared = await prepare(t, root, { now: localNow });
    assert.equal(prepared.versionCount, 2);
    assert.equal(prepared.directiveCount, 2);
    assert.ok(prepared.sourceLabel.includes(sourceDir));
    assert.notEqual(prepared.catalogDir, sourceDir);
    const source = createLedgerCatalog(sourceDir), copy = createLedgerCatalog(prepared.catalogDir);
    assert.deepEqual(await copy.list(), await source.list());
    for (const version of sourceManifest.versions) {
        assert.deepEqual(await copy.get(version.id), await source.get(version.id));
        assert.deepEqual(await readFile(join(prepared.catalogDir, version.file)), sourceSnapshots.get(version.file));
        assert.deepEqual(await readFile(join(sourceDir, version.file)), sourceSnapshots.get(version.file));
    }
    const state = await stateFor(prepared);
    assert.equal(state.payload.cards.length, 2, 'history is for browsing, not duplicated into the current working copy');
    assert.equal(state.payload.ledgerBaseline.versionId, sourceManifest.latestVersionId);
    assert.ok(state.payload.cards.every(card => card.ledgerVersionId === sourceManifest.latestVersionId));
    assert.deepEqual(state.payload.cards.map(card => card.directive), (await source.get(sourceManifest.latestVersionId)).ledger.directives);
    assert.deepEqual(state.payload.cores, []);
    assert.deepEqual(await readFile(join(sourceDir, 'index.json')), sourceIndex);
    assert.deepEqual(await readFile(join(root, '.data/state.json')), stateBefore);
});

test('an explicit catalog path is resolved against the requested project root', async t => {
    const root = await fixtureRoot(t);
    const sourceDir = join(root, 'chosen-history');
    const manifest = await writeCatalogFixture(sourceDir);
    const prepared = await prepare(t, root, { catalogDir: 'chosen-history' });
    assert.ok(prepared.sourceLabel.includes(sourceDir));
    assert.equal((await createLedgerCatalog(prepared.catalogDir).list()).latestVersionId, manifest.latestVersionId);
});

test('invalid or incomplete synchronized history fails instead of falling back to the bundled JSON', async t => {
    const root = await fixtureRoot(t);
    const sourceDir = join(root, 'resources/ledgers');
    await mkdir(sourceDir, { recursive: true });
    await writeFile(join(sourceDir, 'index.json'), '{"not":"a catalog"}');
    await assert.rejects(prepareLocalLedgerData(root));
    const valid = await writeCatalogFixture(sourceDir);
    await rm(join(sourceDir, valid.versions.at(-1).file));
    await assert.rejects(prepareLocalLedgerData(root), undefined, 'missing older snapshot must fail even when latest is valid');
    await writeCatalogFixture(sourceDir);
    await writeFile(join(sourceDir, valid.versions.at(-1).file), '{}');
    await assert.rejects(prepareLocalLedgerData(root), undefined, 'corrupt older snapshot must fail');
    const emptyManifest = { ...valid, versions: [] };
    await writeFile(join(sourceDir, 'index.json'), JSON.stringify(emptyManifest));
    await assert.rejects(prepareLocalLedgerData(root));
    await assert.rejects(prepareLocalLedgerData(root, { catalogDir: 'missing-history' }));
});

test('missing or invalid selected JSON is rejected without truncating or substituting sample data', async t => {
    const root = await fixtureRoot(t);
    const file = join(root, 'selected.json');
    await assert.rejects(prepareLocalLedgerData(root, { ledgerPath: 'selected.json' }));
    const [prefix, suffix] = JSON.stringify(oneLedger('INVALID_UTF8_MARKER')).split('INVALID_UTF8_MARKER');
    for (const bytes of [
        Buffer.from('{invalid json'),
        Buffer.concat([Buffer.from(prefix), Buffer.from([0xff]), Buffer.from(suffix)]),
        Buffer.alloc(MAX_LEDGER_BYTES + 1, 0x20),
        Buffer.from(JSON.stringify({ directives: Array.from({ length: 501 }, (_, index) => ({ ...exampleDirective, id: `record-${index}` })) }))
    ]) {
        await writeFile(file, bytes);
        await assert.rejects(prepareLocalLedgerData(root, { ledgerPath: 'selected.json' }));
        assert.deepEqual(await readFile(file), bytes);
    }
});

test('source options are mutually exclusive and cannot silently choose a different input', async t => {
    const root = await fixtureRoot(t);
    await assert.rejects(prepareLocalLedgerData(root, { ledgerPath: 'docs/expert_directives.json', catalogDir: 'resources/ledgers' }));
});

test('orphaned synchronized snapshots without their index fail instead of hiding lost history behind the bundled file', async t => {
    const root = await fixtureRoot(t);
    const snapshotsDir = join(root, 'resources/ledgers/snapshots');
    await mkdir(snapshotsDir, { recursive: true });
    const bytes = Buffer.from(JSON.stringify(oneLedger('以前に取得した台帳。')));
    const path = join(snapshotsDir, 'retained-version.json');
    await writeFile(path, bytes);
    await assert.rejects(prepareLocalLedgerData(root));
    assert.deepEqual(await readFile(path), bytes);
    await assert.rejects(readFile(join(root, 'resources/ledgers/index.json')), { code: 'ENOENT' });
});
