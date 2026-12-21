import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalLedgerVersionStore, syncLedgerV2 } from '../../scripts/ledger-sync.mjs';
import { createLedgerCatalog } from '../../server/ledger-catalog.js';
import { diffDirectives } from '../../shared/ledger-diff.js';
import { parseLedgerV2 } from '../../shared/directives.js';
import { catalogHashForV2, sha256, validateManifestV2 } from '../../shared/ledger-version-contract.js';

const sourceProjectId = 'fictional-source-capacity';
const internalProjectId = 'fictional-internal-capacity';
const mappings = {
  sourceProjectIdField: 'project_id',
  mappings: [{ sourceProjectId, internalProjectId }],
};
const commitSha = 'a'.repeat(40);
const rootTreeSha = 'b'.repeat(40);
const resourceTreeSha = 'c'.repeat(40);

function records(count, revision = 0) {
  return Array.from({ length: count }, (_, index) => ({
    id: `fixture-${String(index).padStart(4, '0')}`,
    project_id: sourceProjectId,
    kind: 'fact',
    text: `Fictional fixture record ${index}, revision ${revision}.`,
    scope: `fictional scope ${index}`,
    source: 'synthetic capacity test',
    topics: ['fixture', `group-${index % 10}`],
  }));
}

function changedRecords(base) {
  const next = base.slice(1).map(record => ({ ...record }));
  next[0].text = `${next[0].text} Body changed.`;
  next[1].scope = `${next[1].scope} Property changed.`;
  next.push({ ...base[0], id: 'fixture-added-0000', text: 'Added synthetic fixture record.' });
  return next;
}

function sourceFetch(source) {
  const bytes = Buffer.from(JSON.stringify({ note: 'synthetic metadata', directives: source }));
  const blobSha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  return async url => {
    const path = new URL(url).pathname;
    let body;
    if (path.endsWith('/commits/main')) body = { sha: commitSha, commit: { tree: { sha: rootTreeSha } } };
    else if (path.endsWith(`/git/trees/${rootTreeSha}`)) body = { truncated: false, tree: [{ path: 'resources', type: 'tree', sha: resourceTreeSha }] };
    else if (path.endsWith(`/git/trees/${resourceTreeSha}`)) body = { truncated: false, tree: [{ path: 'expert_directives.json', type: 'blob', mode: '100644', sha: blobSha, size: bytes.length }] };
    else if (path.endsWith(`/git/blobs/${blobSha}`)) body = { sha: blobSha, size: bytes.length, encoding: 'base64', content: bytes.toString('base64') };
    else throw new Error(`Unexpected mocked route: ${path}`);
    return { ok: true, status: 200, json: async () => structuredClone(body) };
  };
}

async function writeV1Catalog(directory, directives) {
  await mkdir(join(directory, 'snapshots'), { recursive: true });
  const bytes = Buffer.from(JSON.stringify({ directives }));
  const digest = sha256(bytes);
  const id = `fixture_capacity_${directives.length}_${digest.slice(0, 16)}`;
  const filename = `snapshots/${id}.json`;
  await writeFile(join(directory, filename), bytes, { flag: 'wx' });
  const version = {
    id,
    label: 'Synthetic capacity fixture',
    date: '2026-01-01',
    filename: `expert_directives_2026-01-01.json`,
    file: filename,
    sha256: digest,
    gitBlobSha: 'd'.repeat(40),
    sourceCommit: 'e'.repeat(40),
    directiveCount: directives.length,
    bytes: bytes.length,
  };
  const manifest = {
    schemaVersion: 1,
    catalogHash: sha256(JSON.stringify([version])),
    latestVersionId: id,
    source: { repo: 'fictional/source', ref: 'main', directory: 'resources', commitSha: version.sourceCommit },
    versions: [version],
  };
  await writeFile(join(directory, 'index.json'), JSON.stringify(manifest));
  return { id, bytes };
}

test('synthetic 500, 517 and 1000 record capacity chain preserves IDs across v2 storage and diff', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ledger-v2-capacity-chain-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  for (const count of [500, 517, 1000]) {
    const outputDir = join(root, `v2-${count}`);
    const before = records(count);
    const after = changedRecords(before);
    const started = performance.now();
    const heapBefore = process.memoryUsage().heapUsed;
    const initial = await syncLedgerV2({
      outputDir,
      token: 'synthetic-test-token',
      mappings,
      fetchImpl: sourceFetch(before),
      now: () => '2026-01-01T00:00:00.000Z',
    });
    const repeat = await syncLedgerV2({
      outputDir,
      token: 'synthetic-test-token',
      mappings,
      fetchImpl: sourceFetch(before),
      now: () => '2026-01-01T00:00:01.000Z',
    });
    assert.equal(repeat.changed, false, `repeat registration is idempotent at ${count}`);
    assert.equal(repeat.version.id, initial.version.id);
    assert.equal(repeat.manifest.projects[0].versions.length, 1);

    const updated = await syncLedgerV2({
      outputDir,
      token: 'synthetic-test-token',
      mappings,
      fetchImpl: sourceFetch(after),
      now: () => '2026-01-01T00:00:02.000Z',
    });
    const store = createLocalLedgerVersionStore(outputDir);
    const manifest = await store.readManifest();
    const firstVersion = manifest.projects[0].versions[1];
    const latestVersion = manifest.projects[0].versions[0];
    assert.equal(manifest.projects[0].versions.length, 2);
    assert.equal(initial.version.id, firstVersion.id);
    assert.equal(updated.version.id, latestVersion.id);
    assert.equal(validateManifestV2(manifest).catalogHash, manifest.catalogHash);

    const firstBytes = await store.readSnapshot(firstVersion.snapshotKey);
    const latestBytes = await store.readSnapshot(latestVersion.snapshotKey);
    const rereadBefore = parseLedgerV2(firstBytes.toString('utf8')).directives;
    const rereadAfter = parseLedgerV2(latestBytes.toString('utf8')).directives;
    assert.deepEqual(rereadBefore.map(record => record.id), before.map(record => record.id));
    assert.deepEqual(rereadAfter.map(record => record.id), after.map(record => record.id));

    const diff = diffDirectives({
      projectId: internalProjectId,
      fromVersionId: firstVersion.id,
      toVersionId: latestVersion.id,
      fromDirectives: rereadBefore,
      toDirectives: rereadAfter,
    });
    assert.deepEqual(diff.counts, { added: 1, removed: 1, modified: 2, unchanged: count - 3 });
    assert.deepEqual(diff.added.map(record => record.id), ['fixture-added-0000']);
    assert.deepEqual(diff.removed.map(record => record.id), ['fixture-0000']);
    assert.deepEqual(diff.modified.map(record => record.id), ['fixture-0001', 'fixture-0002']);
    assert.deepEqual(diff.unchanged.map(record => record.id), before.slice(3).map(record => record.id));
    assert.equal(new Set([...diff.added, ...diff.removed, ...diff.modified, ...diff.unchanged].map(record => record.id)).size, count + 1);

    const unknownOutput = join(root, `unknown-${count}`);
    await assert.rejects(syncLedgerV2({
      outputDir: unknownOutput,
      token: 'synthetic-test-token',
      mappings: { sourceProjectIdField: 'project_id', mappings: [{ sourceProjectId: 'fictional-unmapped', internalProjectId }] },
      fetchImpl: sourceFetch(before),
    }), /Unknown/);
    assert.equal(await createLocalLedgerVersionStore(unknownOutput).readManifest(), null);

    console.log(JSON.stringify({
      count,
      elapsedMs: +(performance.now() - started).toFixed(2),
      heapDeltaBytes: process.memoryUsage().heapUsed - heapBefore,
      sourceBytes: Buffer.byteLength(JSON.stringify(before)),
      firstSnapshotBytes: firstBytes.length,
      latestSnapshotBytes: latestBytes.length,
      diffBytes: Buffer.byteLength(JSON.stringify(diff)),
    }));
  }
});

test('current v1 catalog version and detail reads expose the supported 500 record fixture without truncation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ledger-v1-capacity-api-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const catalogDir = join(root, 'catalog');
  const sourceDirectives = records(500).map(({ project_id, ...record }) => record);
  const { id } = await writeV1Catalog(catalogDir, sourceDirectives);
  const catalog = createLedgerCatalog(catalogDir);
  const listing = await catalog.list();
  assert.equal(listing.latestVersionId, id);
  assert.equal(listing.versions.length, 1);
  assert.equal(listing.versions[0].directiveCount, 500);
  const detail = await catalog.get(id);
  assert.equal(detail.ledger.directives.length, 500);
  assert.deepEqual(detail.ledger.directives.map(record => record.id), sourceDirectives.map(record => record.id));
});
