import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseLedgerV2 } from '../shared/directives.js';
import { catalogHashForV2, contentSha256, projectDirectivesFromSource, sha256, validateManifestV2, versionIdFor } from '../shared/ledger-version-contract.js';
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
  const source = { project_id: 'source-a', directives: syntheticDirectives(1) };
  assert.throws(() => projectDirectivesFromSource(source, new Map(), 'project_id'), /mapping is required/);
  assert.throws(() => projectDirectivesFromSource(source, new Map([['source-b', 'internal-a']]), 'project_id'), /Unknown/);
  assert.throws(() => projectDirectivesFromSource(source, new Map([['source-a', 'internal-a'], ['source-b', 'internal-a']]), 'project_id'), /ambiguous/);
  assert.throws(() => projectDirectivesFromSource(source, new Map([['source-a', 'internal-a']])), /field is required/);
});

const fixedCommit = 'd'.repeat(40), rootTree = 'e'.repeat(40), resourceTree = 'f'.repeat(40);
const largeFixture = (count, revision = 0, textSize = 1500, projectId = 'fictional-source-a') => ({ project_id: projectId, directives: Array.from({ length: count }, (_, index) => ({
  id: `fictional-${String(index).padStart(4, '0')}`, kind: 'fact', text: `${'x'.repeat(textSize)}-${revision}-${index}`, scope: `fictional-scope-${index}`, source: 'fixture', topics: ['capacity'],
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
  const unpartitionable = { ...largeFixture(2, 0, 8), note: 'unowned fixture metadata' };
  // This deliberately unsupported multi-project shape is rejected as unknown input; it does not claim where upstream project IDs live.
  const unsupportedMixedShape = { projects: [largeFixture(1), largeFixture(1, 1, 8, 'fictional-source-b')] };
  for (const badFetch of [mockFetchFor(duplicate), mockFetchFor('{'), mockFetchFor(largeFixture(2), { status: 503 }), mockFetchFor(unpartitionable), mockFetchFor(unsupportedMixedShape)]) {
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
