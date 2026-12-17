import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseLedger, parseLocalPreviewLedger } from '../shared/directives.js';
import { initializeLocalPreview, resolveOriginalRepositoryRoot } from '../scripts/ledger-local-preview.mjs';
import { syntheticDirectives } from './ledger-fixtures.js';

const directive = (id, projectId, extra = {}) => ({
  id, kind: 'future-kind-from-fixture', text: `fictional directive ${id}`, scope: 'fixture', source: 'fixture', topics: ['fixture'],
  ...(projectId ? { project_id: projectId } : {}), source_rating: { confidence: 'fictional' }, ...extra,
});

async function makeLocalRepo(t) {
  const root = await mkdtemp(join(tmpdir(), 'abkp-local-preview-'));
  const snapshotsDir = join(root, 'resources', 'ledgers', 'snapshots');
  await import('node:fs/promises').then(fs => fs.mkdir(snapshotsDir, { recursive: true }));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, snapshotsDir };
}

test('local preview parser retains 517/1000 records, unknown kinds, project IDs and valid unknown attributes', () => {
  const one = directive('fixture-0001', 'source-a', { new_source_attribute: ['preserve', 42] });
  assert.deepEqual(parseLocalPreviewLedger(JSON.stringify({ directives: [one] })).directives[0], one);
  for (const count of [517, 1000]) {
    const records = syntheticDirectives(count).map((record, index) => ({ ...record, project_id: `fictional-source-${index % 8}`, kind: index === 0 ? 'future-kind' : record.kind, source_extension: { fixture: index } }));
    const text = JSON.stringify({ directives: records, unknown_envelope_attribute: { test: true } });
    assert.equal(parseLocalPreviewLedger(text).directives.length, count);
  }
  const oversizedBytes = JSON.stringify({ directives: Array.from({ length: 1000 }, (_, index) => directive(`large-${index}`, 'fixture', { text: 'x'.repeat(1300) })) });
  assert.ok(Buffer.byteLength(oversizedBytes) > 1024 * 1024);
  assert.equal(parseLocalPreviewLedger(oversizedBytes, { maxBytes: 4 * 1024 * 1024, maxDirectives: 2000 }).directives.length, 1000);
  assert.throws(() => parseLocalPreviewLedger(oversizedBytes, { maxBytes: 1024 * 1024 }), { status: 413 });
  assert.throws(() => parseLedger(JSON.stringify({ directives: [directive('legacy', 'source-a')] })), /項目が無効/);
});

test('local catalog registers synthetic 405 historical and 517 latest files with recalculated diff and project counts', async t => {
  const { root, snapshotsDir } = await makeLocalRepo(t);
  const historical = { directives: Array.from({ length: 405 }, (_, index) => directive(`fixture-${String(index + 1).padStart(4, '0')}`, null)) };
  const latest = { directives: Array.from({ length: 517 }, (_, index) => directive(`fixture-${String(index + 1).padStart(4, '0')}`, `fictional-source-${index % 8}`)) };
  const historicalBytes = Buffer.from(JSON.stringify(historical)), latestBytes = Buffer.from(JSON.stringify(latest));
  const historicalPath = join(snapshotsDir, 'expert_directives_historical.json');
  const latestPath = join(snapshotsDir, 'expert_directives_20261217_01.json');
  await writeFile(historicalPath, historicalBytes, { flag: 'wx' });
  await writeFile(latestPath, latestBytes, { flag: 'wx' });
  const before = [await readFile(historicalPath), await readFile(latestPath)];
  const options = { repoRoot: root, requireIgnoredCatalog: false, now: () => '2026-12-17T00:00:00.000Z' };
  const first = await initializeLocalPreview(options);
  assert.equal(first.changed, true);
  assert.equal(first.catalog.versions.length, 2);
  const [history, current] = first.catalog.versions;
  assert.equal(history.recordCount, 405);
  assert.equal(history.sourceProjectCount, 0);
  assert.equal(history.unclassifiedRecordCount, 405);
  assert.equal(history.capturedAt, null);
  assert.equal(current.recordCount, 517);
  assert.equal(current.sourceProjectCount, 8);
  assert.equal(current.previousVersionId, history.versionId);
  assert.deepEqual(current.diffCounts, { added: 112, removed: 0, modified: 405, unchanged: 0 });
  assert.equal(current.source.sourceCommit, null);
  assert.equal(current.integrity.rawSha256, true);
  assert.equal(current.integrity.sourceBlobSha, true);
  assert.deepEqual(await readFile(historicalPath), before[0]);
  assert.deepEqual(await readFile(latestPath), before[1]);
  const catalogPath = join(snapshotsDir, '.local-preview', 'catalog.json');
  const catalogBytes = await readFile(catalogPath);
  const second = await initializeLocalPreview({ ...options, now: () => '2026-12-18T00:00:00.000Z' });
  assert.equal(second.changed, false);
  assert.deepEqual(await readFile(catalogPath), catalogBytes);
});

test('same-content dated files remain one catalog version with a source-file alias', async t => {
  const { root, snapshotsDir } = await makeLocalRepo(t);
  const source = { directives: [directive('same-fixture', 'fictional-source')] };
  await writeFile(join(snapshotsDir, 'expert_directives_historical.json'), JSON.stringify(source));
  await writeFile(join(snapshotsDir, 'expert_directives_20261217_01.json'), JSON.stringify(source));
  const result = await initializeLocalPreview({ repoRoot: root, requireIgnoredCatalog: false });
  assert.equal(result.catalog.versions.length, 1);
  assert.equal(result.catalog.latestVersionId, result.catalog.versions[0].versionId);
  assert.equal(result.catalog.versions[0].sourceFiles.length, 2);
});

test('original project root is derived from Git common-dir rather than worker Worktree path', () => {
  const cwd = '/virtual/worktrees/ledger-sync';
  const root = '/virtual/original-project';
  const found = resolveOriginalRepositoryRoot({ cwd, execFileSyncImpl: (command, args) => {
    assert.equal(command, 'git');
    if (args[1] === '--show-toplevel') return `${cwd}\n`;
    assert.deepEqual(args, ['rev-parse', '--git-common-dir']);
    return `${root}/.git\n`;
  } });
  assert.equal(found, root);
});
