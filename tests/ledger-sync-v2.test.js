import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseLedger, parseLedgerV2 } from '../shared/directives.js';
import { catalogHashForV2, contentSha256, projectDirectivesFromSource, sha256, validateFixedSourceEnvelope, validateManifestV2, versionIdFor } from '../shared/ledger-version-contract.js';
import { createLocalLedgerVersionStore, runLedgerV2Cli, syncLedgerV2 } from '../scripts/ledger-sync.mjs';
import { diffDirectives } from '../shared/ledger-diff.js';
import { syntheticDirectives, syntheticLedger } from './ledger-fixtures.js';

test('v2 parser passes 517 and 1000 fictional directives while v1 default remains bounded', () => {
  for (const count of [500, 501, 517, 1000]) {
    const text = syntheticLedger(syntheticDirectives(count));
    assert.equal(parseLedgerV2(text).directives.length, count);
  }
  assert.throws(() => parseLedgerV2(syntheticLedger(syntheticDirectives(2), { project_id: 'unknown' })), /項目が無効/);
});

test('manifest v2 validates identity, catalog hash and complete immutable snapshot bytes', () => {
  const ledger = { directives: syntheticDirectives(3) };
  const bytes = Buffer.from(JSON.stringify(ledger));
  const hash = contentSha256(ledger), projectId = 'fictional-project-a';
  const id = versionIdFor(projectId, 1, hash);
  const manifest = { schemaVersion: 2, catalogHash: '0'.repeat(64), source: {
    repository: 'abist-co-ltd/catia-agent-pipeline', path: 'resources/expert_directives.json', ref: 'main',
    commitSha: 'a'.repeat(40), blobSha: 'b'.repeat(40), fetchedAt: '2026-01-01T00:00:00.000Z',
  }, projects: [{ projectId, mappingRevision: 'c'.repeat(64), latestVersionId: id, versions: [{
    id, sequence: 1, capturedAt: '2026-01-01T00:00:00.000Z', sourceCommit: 'a'.repeat(40), sourceBlobSha: 'b'.repeat(40),
    contentSha256: hash, sha256: sha256(bytes), directiveCount: 3, bytes: bytes.length, snapshotKey: `snapshots/${sha256(projectId).slice(0, 12)}/${id}.json`,
  }] }] };
  manifest.catalogHash = catalogHashForV2(manifest);
  assert.equal(validateManifestV2(manifest, { readSnapshot: () => bytes }), manifest);
  assert.throws(() => validateManifestV2(manifest, { readSnapshot: () => Buffer.from('bad') }), /snapshot integrity/);
});

test('unknown or absent project mappings fail closed', () => {
  const source = { note: 'fixture metadata', directives: syntheticDirectives(1).map(record => ({ ...record, project_id: 'source-a' })) };
  assert.throws(() => projectDirectivesFromSource(source, new Map(), 'project_id'), /mapping is required/);
  assert.throws(() => projectDirectivesFromSource(source, new Map([['source-b', 'internal-a']]), 'project_id'), /Unknown/);
  assert.throws(() => projectDirectivesFromSource(source, new Map([['source-a', 'internal-a'], ['source-b', 'internal-a']]), 'project_id'), /ambiguous/);
  assert.throws(() => projectDirectivesFromSource(source, new Map([['source-a', 'internal-a']])), /must be project_id/);
});

test('fixed source envelope and directive metadata enforce legacy and V2 field bounds', () => {
  const sourceRecord = { ...syntheticDirectives(1)[0], project_id: 'source-a', status: 's'.repeat(32), superseded_by: 'b'.repeat(120), superseded_note: 'n'.repeat(2000) };
  const source = {
    directives: [sourceRecord], incomplete: true, incomplete_reason: 'r'.repeat(12000),
    kinds: { ['k'.repeat(100)]: 'v'.repeat(6000) }, match_note: 'm'.repeat(12000),
    note: 't'.repeat(12000), sources: { ['q'.repeat(100)]: 'w'.repeat(6000) },
  };
  const projected = projectDirectivesFromSource(source, new Map([['source-a', 'fictional-internal-a']]), 'project_id');
  assert.equal(projected[0].ledger.directives[0].status.length, 32);
  assert.equal(projected[0].ledger.directives[0].superseded_by.length, 120);
  assert.equal(projected[0].ledger.directives[0].superseded_note.length, 2000);

  for (const field of ['note', 'incomplete_reason', 'match_note']) {
    assert.throws(() => validateFixedSourceEnvelope({ ...source, [field]: 'x'.repeat(12001) }), new RegExp(field));
  }
  assert.throws(() => validateFixedSourceEnvelope({ ...source, kinds: { ['k'.repeat(101)]: 'value' } }), /kinds/);
  assert.throws(() => validateFixedSourceEnvelope({ ...source, kinds: { fixture: 'v'.repeat(6001) } }), /kinds/);
  assert.throws(() => validateFixedSourceEnvelope({ ...source, sources: { fixture: 'v'.repeat(6001) } }), /sources/);
  for (const [field, maxLength] of [['status', 32], ['superseded_by', 120], ['superseded_note', 2000]]) {
    const oversized = { ...sourceRecord, [field]: 'x'.repeat(maxLength + 1) };
    assert.throws(() => projectDirectivesFromSource({ directives: [oversized] }, new Map([['source-a', 'fictional-internal-a']]), 'project_id'), new RegExp(field));
  }
  assert.throws(() => parseLedger(JSON.stringify({ directives: [{ ...syntheticDirectives(1)[0], status: 'v1 remains strict' }] })), /項目が無効/);
});

const fixedCommit = 'd'.repeat(40), rootTree = 'e'.repeat(40), resourceTree = 'f'.repeat(40);
const largeFixture = (count, revision = 0, textSize = 1500, projectId = 'fictional-source-a') => ({ note: 'fixture metadata', incomplete: false, incomplete_reason: 'fixture metadata', kinds: { fact: 'fixture kind' }, match_note: 'fixture metadata', sources: { fixture: 'fixture source' }, directives: Array.from({ length: count }, (_, index) => ({
  id: `fictional-${String(index).padStart(4, '0')}`, project_id: projectId, kind: 'fact', text: `${'x'.repeat(textSize)}-${revision}-${index}`, scope: `fictional-scope-${index}`, source: 'fixture', topics: ['capacity'],
})) });
function mockFetchFor(value, { status = 200, commit = fixedCommit } = {}) {
  const payload = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)), blobSha = createHash('sha1').update(`blob ${payload.length}\0`).update(payload).digest('hex');
  return async url => {
    const path = new URL(url).pathname;
    let body;
    if (path.endsWith('/commits/main')) body = { sha: commit, commit: { tree: { sha: rootTree } } };
    else if (path.endsWith(`/git/trees/${rootTree}`)) body = { truncated: false, tree: [{ path: 'resources', type: 'tree', sha: resourceTree }] };
    else if (path.endsWith(`/git/trees/${resourceTree}`)) body = { truncated: false, tree: [{ path: 'expert_directives.json', type: 'blob', mode: '100644', sha: blobSha, size: payload.length }] };
    else if (path.endsWith(`/git/blobs/${blobSha}`)) body = { sha: blobSha, size: payload.length, encoding: 'base64', content: payload.toString('base64') };
    else throw new Error(`Unexpected mocked route ${path}`);
    return { ok: status === 200, status, json: async () => structuredClone(body) };
  };
}
const mapping = { sourceProjectIdField: 'project_id', mappings: [{ sourceProjectId: 'fictional-source-a', internalProjectId: 'fictional-internal-a' }] };

test('v2 sync fully parses, diffs, and persists 517 and 1000 records above the legacy byte ceiling', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-v2-capacity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const count of [500, 501, 517, 1000]) {
    const outputDir = join(dir, String(count));
    const started = performance.now(), heapBefore = process.memoryUsage().heapUsed;
    let peakHeapUsed = heapBefore;
    const sampler = setInterval(() => { peakHeapUsed = Math.max(peakHeapUsed, process.memoryUsage().heapUsed); }, 5);
    const first = await syncLedgerV2({ outputDir, token: 'fictional-test-token', mappings: mapping, fetchImpl: mockFetchFor(largeFixture(count)), now: () => '2026-01-01T00:00:00.000Z' });
    const readStarted = performance.now();
    const saved = await createLocalLedgerVersionStore(outputDir).readSnapshot(first.version.snapshotKey);
    const readMs = +(performance.now() - readStarted).toFixed(3);
    const decoded = parseLedgerV2(saved.toString('utf8'));
    assert.equal(decoded.directives.length, count);
    assert.equal('note' in decoded, false, 'unowned top-level metadata must not be copied into project snapshots');
    const byteCount = Buffer.byteLength(JSON.stringify(largeFixture(count)));
    assert.ok(count !== 1000 || byteCount > 1024 * 1024, '1000 fixture exceeds the legacy 1 MiB ceiling');
    const second = await syncLedgerV2({ outputDir, token: 'fictional-test-token', mappings: mapping, fetchImpl: mockFetchFor(largeFixture(count)), now: () => '2026-01-01T00:00:01.000Z' });
    assert.equal(second.changed, false);
    const changed = await syncLedgerV2({ outputDir, token: 'fictional-test-token', mappings: mapping, fetchImpl: mockFetchFor(largeFixture(count, 1)), now: () => '2026-01-01T00:00:02.000Z' });
    const changedBytes = await createLocalLedgerVersionStore(outputDir).readSnapshot(changed.version.snapshotKey);
    const diffStarted = performance.now();
    const diff = diffDirectives({ projectId: 'fictional-internal-a', fromVersionId: first.version.id, toVersionId: changed.version.id,
      fromDirectives: decoded.directives, toDirectives: parseLedgerV2(changedBytes.toString('utf8')).directives });
    const diffMs = +(performance.now() - diffStarted).toFixed(3);
    assert.equal(diff.counts.modified, count);
    const manifest = await createLocalLedgerVersionStore(outputDir).readManifest();
    assert.equal(validateManifestV2(manifest).schemaVersion, 2);
    clearInterval(sampler);
    console.log(JSON.stringify({ count, totalMs: +(performance.now() - started).toFixed(1), parseMs: first.metrics.parseMs, diffMs, writeSnapshotMs: first.metrics.persistSnapshotMs, writeManifestMs: first.metrics.manifestMs, readMs, peakHeapDeltaBytes: peakHeapUsed - heapBefore, sourceBytes: byteCount, storedSnapshotBytes: saved.length }));
  }
});

test('unchanged content durably refreshes resolved source commit/blob without creating a version', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-v2-source-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outputDir = join(dir, 'store'), value = largeFixture(3, 0, 8);
  const first = await syncLedgerV2({ outputDir, token: 'fictional-test-token', mappings: mapping, fetchImpl: mockFetchFor(value, { commit: fixedCommit }), now: () => '2026-01-01T00:00:00.000Z' });
  const checkedCommit = 'c'.repeat(40);
  const checked = await syncLedgerV2({ outputDir, token: 'fictional-test-token', mappings: mapping, fetchImpl: mockFetchFor(value, { commit: checkedCommit }), now: () => '2026-01-01T00:00:01.000Z' });
  assert.equal(checked.changed, false);
  assert.equal(checked.version.id, first.version.id);
  assert.equal(checked.manifest.projects[0].versions.length, 1);
  assert.equal(checked.sourceCheck.commitSha, checkedCommit);
  assert.equal(checked.manifest.source.commitSha, checkedCommit);
  assert.equal(checked.manifest.source.blobSha, first.version.sourceBlobSha);
  assert.equal(validateManifestV2(checked.manifest).schemaVersion, 2);
});

test('raw source archive is exact, immutable, and idempotent by Git blob SHA', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-v2-source-archive-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outputDir = join(dir, 'store');
  const source = largeFixture(5, 0, 10);
  source.directives[0].status = 'fictional-status';
  source.directives[0].superseded_by = 'fictional-next';
  source.directives[0].superseded_note = 'fictional note';
  const expectedRaw = Buffer.from(JSON.stringify(source));
  const first = await syncLedgerV2({ outputDir, token: 'fictional-test-token', mappings: mapping, fetchImpl: mockFetchFor(source) });
  const archivePath = join(outputDir, 'source-snapshots', `${first.version.sourceBlobSha}.json`);
  assert.deepEqual(await readFile(archivePath), expectedRaw);
  const snapshot = JSON.parse((await readFile(join(outputDir, first.version.snapshotKey))).toString('utf8'));
  assert.equal(snapshot.note, undefined);
  assert.equal(snapshot.directives[0].status, 'fictional-status');
  assert.equal(snapshot.directives[0].superseded_by, 'fictional-next');
  assert.equal(snapshot.directives[0].superseded_note, 'fictional note');
  await syncLedgerV2({ outputDir, token: 'fictional-test-token', mappings: mapping, fetchImpl: mockFetchFor(source) });
  assert.deepEqual(await readdir(join(outputDir, 'source-snapshots')), [`${first.version.sourceBlobSha}.json`]);
  assert.deepEqual(await readFile(archivePath), expectedRaw);
  const manifestBefore = await readFile(join(outputDir, 'index.json'), 'utf8');
  await writeFile(archivePath, 'corrupt fixture archive');
  await assert.rejects(syncLedgerV2({ outputDir, token: 'fictional-test-token', mappings: mapping, fetchImpl: mockFetchFor(source) }), /Existing raw source archive/);
  assert.equal(await readFile(archivePath, 'utf8'), 'corrupt fixture archive');
  assert.equal(await readFile(join(outputDir, 'index.json'), 'utf8'), manifestBefore);
});

test('missing mapping and unknown source envelope fail before raw archive or manifest publication', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-v2-archive-fail-closed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outputDir = join(dir, 'store'), source = largeFixture(2, 0, 8);
  const noMapping = { sourceProjectIdField: 'project_id', mappings: [] };
  await assert.rejects(syncLedgerV2({ outputDir, token: 'fictional-test-token', mappings: noMapping, fetchImpl: mockFetchFor(source) }), /mapping/);
  await assert.rejects(readdir(join(outputDir, 'source-snapshots')), { code: 'ENOENT' });
  const unknownMapping = { sourceProjectIdField: 'project_id', mappings: [{ sourceProjectId: 'unmapped-source', internalProjectId: 'fictional-internal-a' }] };
  await assert.rejects(syncLedgerV2({ outputDir, token: 'fictional-test-token', mappings: unknownMapping, fetchImpl: mockFetchFor(source) }), /Unknown/);
  await assert.rejects(readdir(join(outputDir, 'source-snapshots')), { code: 'ENOENT' });
  const first = await syncLedgerV2({ outputDir, token: 'fictional-test-token', mappings: mapping, fetchImpl: mockFetchFor(source) });
  const manifestBefore = await readFile(join(outputDir, 'index.json'), 'utf8');
  const archivesBefore = await readdir(join(outputDir, 'source-snapshots'));
  const unsupported = { ...source, unknown_fixture_envelope: 'rejected' };
  await assert.rejects(syncLedgerV2({ outputDir, token: 'fictional-test-token', mappings: mapping, fetchImpl: mockFetchFor(unsupported) }), /Unsupported fixed source envelope/);
  assert.equal(await readFile(join(outputDir, 'index.json'), 'utf8'), manifestBefore);
  assert.deepEqual(await readdir(join(outputDir, 'source-snapshots')), archivesBefore);
  assert.ok(first.version);
});

test('explicit v2 CLI adapter requires mapping config and only accepts mock source fetches in tests', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-v2-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let fetchCalls = 0;
  const fetchImpl = async (...args) => { fetchCalls++; return mockFetchFor(largeFixture(2, 0, 8))(...args); };
  await assert.rejects(runLedgerV2Cli({ outputDir: join(dir, 'missing'), token: 'fictional-test-token', fetchImpl }), /--mapping-config/);
  assert.equal(fetchCalls, 0);
  const configPath = join(dir, 'fictional-mapping.json');
  await writeFile(configPath, JSON.stringify(mapping));
  const result = await runLedgerV2Cli({ mappingConfigPath: configPath, outputDir: join(dir, 'store'), token: 'fictional-test-token', fetchImpl });
  assert.equal(result.changed, true);
  assert.equal(fetchCalls, 4);
});

test('concurrent syncs for different projects serialize shared manifest publication without losing either project', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-v2-multi-project-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const batchOutput = join(dir, 'batch-store');
  const bothMappings = { sourceProjectIdField: 'project_id', mappings: [
    { sourceProjectId: 'fictional-source-a', internalProjectId: 'fictional-internal-a' },
    { sourceProjectId: 'fictional-source-b', internalProjectId: 'fictional-internal-b' },
  ] };
  const batch = await syncLedgerV2({ outputDir: batchOutput, token: 'fictional-test-token', mappings: bothMappings, fetchImpl: mockFetchFor({
    note: 'fixture metadata', directives: [...largeFixture(2, 0, 8, 'fictional-source-a').directives, ...largeFixture(3, 0, 8, 'fictional-source-b').directives],
  }) });
  assert.equal(batch.versions.length, 2);
  assert.deepEqual(batch.manifest.projects.map(project => project.projectId).sort(), ['fictional-internal-a', 'fictional-internal-b']);
  assert.deepEqual(batch.versions.map(version => version.directiveCount).sort((a, b) => a - b), [2, 3]);

  const outputDir = join(dir, 'store'), baseStore = createLocalLedgerVersionStore(outputDir);
  let arrivals = 0, release;
  const bothReady = new Promise(resolve => { release = resolve; });
  const store = {
    ...baseStore,
    async withManifestLock(fn) {
      arrivals++;
      if (arrivals === 2) release();
      await bothReady;
      return baseStore.withManifestLock(fn);
    },
  };
  const mappingA = { sourceProjectIdField: 'project_id', mappings: [{ sourceProjectId: 'fictional-source-a', internalProjectId: 'fictional-internal-a' }] };
  const mappingB = { sourceProjectIdField: 'project_id', mappings: [{ sourceProjectId: 'fictional-source-b', internalProjectId: 'fictional-internal-b' }] };
  const [a, b] = await Promise.all([
    syncLedgerV2({ outputDir, store, token: 'fictional-test-token', mappings: mappingA, fetchImpl: mockFetchFor(largeFixture(3, 0, 8, 'fictional-source-a')) }),
    syncLedgerV2({ outputDir, store, token: 'fictional-test-token', mappings: mappingB, fetchImpl: mockFetchFor(largeFixture(4, 0, 8, 'fictional-source-b')) }),
  ]);
  assert.equal(a.changed, true);
  assert.equal(b.changed, true);
  const manifest = await baseStore.readManifest();
  assert.deepEqual(manifest.projects.map(project => project.projectId).sort(), ['fictional-internal-a', 'fictional-internal-b']);
  assert.ok(validateManifestV2(manifest));
});

test('mapping, lock, corrupt history, and CAS failures leave the active manifest unchanged', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-v2-recovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outputDir = join(dir, 'store'), store = createLocalLedgerVersionStore(outputDir), fetchImpl = mockFetchFor(largeFixture(2, 0, 8));
  await assert.rejects(syncLedgerV2({ outputDir, token: 'fictional-test-token', mappings: { sourceProjectIdField: 'project_id', mappings: [] }, fetchImpl }), /mapping/);
  await assert.rejects(syncLedgerV2({ outputDir, token: 'fictional-test-token', mappings: { sourceProjectIdField: 'project_id', mappings: [{ sourceProjectId: 'unknown', internalProjectId: 'fictional-b' }] }, fetchImpl }), /Unknown/);
  await assert.rejects(syncLedgerV2({ outputDir, token: 'fictional-test-token', mappings: { sourceProjectIdField: 'project_id', mappings: [mapping.mappings[0], mapping.mappings[0]] }, fetchImpl }), /duplicate|ambiguous/i);
  const first = await syncLedgerV2({ outputDir, token: 'fictional-test-token', mappings: mapping, fetchImpl });
  const changed = await syncLedgerV2({ outputDir, token: 'fictional-test-token', mappings: mapping, fetchImpl: mockFetchFor(largeFixture(2, 1, 8)) });
  const reverted = await syncLedgerV2({ outputDir, token: 'fictional-test-token', mappings: mapping, fetchImpl });
  assert.equal(reverted.version.sequence, 3);
  assert.notEqual(reverted.version.id, first.version.id);
  const before = await readFile(join(outputDir, 'index.json'), 'utf8');
  const duplicate = largeFixture(2, 0, 8); duplicate.directives[1].id = duplicate.directives[0].id;
  // This deliberately unsupported multi-project shape is rejected as unknown input; it does not claim where upstream project IDs live.
  const unsupportedMixedShape = { projects: [largeFixture(1), largeFixture(1, 1, 8, 'fictional-source-b')] };
  const unknownProjectMix = { note: 'fixture metadata', directives: [...largeFixture(1).directives, ...largeFixture(1, 0, 8, 'unmapped-source').directives] };
  for (const badFetch of [mockFetchFor(duplicate), mockFetchFor('{'), mockFetchFor(largeFixture(2), { status: 503 }), mockFetchFor(unsupportedMixedShape), mockFetchFor(unknownProjectMix)]) {
    await assert.rejects(syncLedgerV2({ outputDir, token: 'fictional-test-token', mappings: mapping, fetchImpl: badFetch }));
    assert.equal(await readFile(join(outputDir, 'index.json'), 'utf8'), before);
  }
  await writeFile(join(outputDir, 'index.json'), '{broken');
  const brokenManifest = await readFile(join(outputDir, 'index.json'), 'utf8');
  await assert.rejects(syncLedgerV2({ outputDir, token: 'fictional-test-token', mappings: mapping, fetchImpl }));
  assert.equal(await readFile(join(outputDir, 'index.json'), 'utf8'), brokenManifest);
  await writeFile(join(outputDir, 'index.json'), before);
  await rm(join(outputDir, 'index.json'));
  await assert.rejects(syncLedgerV2({ outputDir, token: 'fictional-test-token', mappings: mapping, fetchImpl }), /without an active manifest/);
  await writeFile(join(outputDir, 'index.json'), before);
  await assert.rejects(store.withProjectLock('fictional-internal-a', () => syncLedgerV2({ outputDir, token: 'fictional-test-token', mappings: mapping, fetchImpl })), /lock is busy/);
  const originalManifestLock = store.withManifestLock;
  store.withManifestLock = fn => originalManifestLock(locked => fn({ ...locked, compareAndSwapManifest: async () => false }));
  await assert.rejects(syncLedgerV2({ outputDir, store, token: 'fictional-test-token', mappings: mapping, fetchImpl: mockFetchFor(largeFixture(2, 2, 8)) }), /compare-and-swap/);
  store.withManifestLock = originalManifestLock;
  assert.equal(await readFile(join(outputDir, 'index.json'), 'utf8'), before);
  await rm(join(outputDir, first.version.snapshotKey));
  await assert.rejects(syncLedgerV2({ outputDir, token: 'fictional-test-token', mappings: mapping, fetchImpl }), /ENOENT|snapshot/i);
  assert.equal(await readFile(join(outputDir, 'index.json'), 'utf8'), before);
});

test('explicit grouped sync keeps 405 and 517 separate, denies unlisted sources and avoids duplicate versions', async t => {
  const outputDir = await mkdtemp(join(tmpdir(), 'ledger-group-'));
  t.after(() => rm(outputDir, { recursive: true, force: true }));
  const pairs = Array.from({length: 8}, (_, i) => ({ sourceProjectId: 'src-' + i, internalProjectId: 'approved' }));
  const config = {sourceProjectIdField: 'project_id', mappings: pairs, allowSharedTarget: true};
  const run = (count, mappings = config) => {
    const data = largeFixture(count, 0, 12);
    data.directives.forEach((d,i) => { d.project_id = 'src-' + (i % 8); });
    return syncLedgerV2({outputDir, token:'fictional-test-token', mappings, fetchImpl:mockFetchFor(data)});
  };
  await assert.rejects(run(405, {...config, allowSharedTarget:false}), /ambiguous/);
  await assert.rejects(run(405, {...config, mappings:[...pairs,pairs[0]]}), /duplicate/);
  await assert.rejects(run(405, {...config, mappings:pairs.slice(1)}), /Unknown/);
  await run(405);
  await run(517);
  const result = await run(517);
  assert.equal(result.changed, false);
  assert.deepEqual(result.manifest.projects.map(p=>p.projectId), ['approved']);
  assert.deepEqual(result.manifest.projects[0].versions.map(v=>v.directiveCount), [517,405]);
  const latest = result.manifest.projects[0].versions[0];
  const sourceSnapshot = JSON.parse(await readFile(join(outputDir, latest.snapshotKey), 'utf8'));
  assert.equal(sourceSnapshot.directives.filter(record => typeof record.sourceProjectId === 'string').length, 517);
  assert.deepEqual([...new Set(sourceSnapshot.directives.map(record => record.sourceProjectId))].sort(), pairs.map(pair => pair.sourceProjectId).sort());
});
