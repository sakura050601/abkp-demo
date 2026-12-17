import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { catalogHashFor, getSyncOptionsFromEnv, parseDatedLedgerFilename, syncLedgers } from '../scripts/ledger-sync.mjs';
import { syntheticDirectives, syntheticLedger } from './ledger-fixtures.js';

// These fixtures exercise a persistent local directory, even when the test
// suite itself runs on a hosted runner. The dedicated guard test enables the
// real Actions environment explicitly; production code is never bypassed.
const inheritedGithubActions = process.env.GITHUB_ACTIONS;
before(() => { delete process.env.GITHUB_ACTIONS; });
after(() => {
  if (inheritedGithubActions === undefined) delete process.env.GITHUB_ACTIONS;
  else process.env.GITHUB_ACTIONS = inheritedGithubActions;
});

const commitA = 'a'.repeat(40), commitB = 'b'.repeat(40), rootTree = 'c'.repeat(40), resourcesTree = 'd'.repeat(40);
const validLedger = (text = '条件に応じて周辺部品を確認する。') => JSON.stringify({ directives: [{
  id: 'dir-0001', kind: 'rule', text, scope: '設計', source: '同期テスト用の架空資料', topics: ['確認'],
}] }, null, 2) + '\n';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function githubFixture(files, { commit = commitA, truncated = false, status = 200, mutateBlob } = {}) {
  const calls = [];
  const blobs = new Map();
  const entries = Object.entries(files).map(([path, text]) => {
    const bytes = Buffer.from(text);
    const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    blobs.set(sha, { sha, size: bytes.length, encoding: 'base64', content: bytes.toString('base64') });
    return { path, mode: '100644', type: 'blob', sha, size: bytes.length };
  });
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    assert.equal(new URL(url).origin, 'https://api.github.com');
    assert.equal(options.headers.Authorization, 'Bearer fixture-readonly-token');
    assert.equal(options.redirect, 'error');
    if (status !== 200) return { ok: false, status, json: async () => ({ message: 'not returned to logs' }) };
    const path = new URL(url).pathname;
    let data;
    if (path === '/repos/example/source/commits/main') data = { sha: commit, commit: { tree: { sha: rootTree } } };
    else if (path === `/repos/example/source/git/trees/${rootTree}`) data = { tree: [{ path: 'resources', type: 'tree', mode: '040000', sha: resourcesTree }], truncated: false };
    else if (path === `/repos/example/source/git/trees/${resourcesTree}`) data = { tree: entries, truncated };
    else if (path.startsWith('/repos/example/source/git/blobs/')) {
      data = structuredClone(blobs.get(path.split('/').at(-1)));
      if (mutateBlob) data = mutateBlob(data);
    } else throw new Error(`Unexpected GitHub route: ${path}`);
    assert.ok(data, 'fixture has a response');
    return { ok: true, status: 200, json: async () => structuredClone(data) };
  };
  return { calls, fetchImpl };
}

async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), 'abkp-ledger-sync-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, outputDir: join(directory, 'resources', 'ledgers') };
}

const optionsFor = (outputDir, fixture, extra = {}) => ({
  repo: 'example/source', ref: 'main', directory: 'resources', mode: 'dated', token: 'fixture-readonly-token',
  outputDir, fetchImpl: fixture.fetchImpl, ...extra,
});

test('dated filenames validate real dates and optional clock/sequence suffixes', () => {
  assert.equal(parseDatedLedgerFilename('expert_directives_2028-02-29.json').label, '2028-02-29');
  assert.equal(parseDatedLedgerFilename('expert_directives_2026-12-08_093015.json').label, '2026-12-08 09:30:15');
  assert.equal(parseDatedLedgerFilename('expert_directives_2026-12-08_12.json').label, '2026-12-08 #12');
  assert.equal(parseDatedLedgerFilename('expert_directives.json'), null);
  assert.equal(parseDatedLedgerFilename('other.json'), null);
  for (const file of ['expert_directives_2026-02-29.json', 'expert_directives_2026-13-01.json', 'expert_directives_2026-12-08_246000.json', 'expert_directives_2026-12-08_0.json', 'expert_directives_20261208.json']) {
    assert.throws(() => parseDatedLedgerFilename(file));
  }
});

test('dry run fetches every dated file at one fixed commit without creating an output directory', async t => {
  const { outputDir } = await workspace(t);
  const fixture = githubFixture({
    'expert_directives_2026-12-07.json': validLedger(),
    'expert_directives_2026-12-08.json': validLedger('新しい条件を確認する。'),
    'expert_directives.json': 'not a dated ledger',
  });
  const result = await syncLedgers(optionsFor(outputDir, fixture, { dryRun: true }));
  assert.equal(result.dryRun, true);
  assert.equal(result.changed, true);
  assert.equal(result.manifest.versions.length, 2);
  assert.equal(result.manifest.source.commitSha, commitA);
  assert.equal(fixture.calls.filter(call => call.url.includes('/commits/')).length, 1);
  assert.equal(fixture.calls.filter(call => call.url.includes('/git/blobs/')).length, 2);
  await assert.rejects(stat(outputDir), { code: 'ENOENT' });
});

test('sync publishes complete byte-preserving snapshots, newest-first metadata, and stable content identities', async t => {
  const { outputDir } = await workspace(t);
  const files = {
    'expert_directives_2026-12-07.json': validLedger(),
    'expert_directives_2026-12-08.json': validLedger('朝の確認。'),
    'expert_directives_2026-12-08_2.json': validLedger('同日追加。'),
    'expert_directives_2026-12-08_093000.json': '\uFEFF' + validLedger('時刻付き。'),
  };
  const result = await syncLedgers(optionsFor(outputDir, githubFixture(files)));
  const manifest = JSON.parse(await readFile(join(outputDir, 'index.json'), 'utf8'));
  assert.equal(manifest.catalogHash, result.manifest.catalogHash);
  assert.equal(manifest.latestVersionId, manifest.versions[0].id);
  assert.deepEqual(manifest.versions.map(version => version.filename), [
    'expert_directives_2026-12-08_093000.json', 'expert_directives_2026-12-08_2.json',
    'expert_directives_2026-12-08.json', 'expert_directives_2026-12-07.json',
  ]);
  for (const version of manifest.versions) {
    assert.match(version.id, /^[A-Za-z0-9._-]+$/);
    assert.equal(version.file, `snapshots/${version.id}.json`);
    const bytes = await readFile(join(outputDir, version.file));
    assert.equal(bytes.toString('utf8'), files[version.filename]);
    assert.equal(version.bytes, bytes.length);
    assert.equal(version.sha256, sha256(bytes));
    assert.equal(version.directiveCount, 1);
    assert.equal(version.sourceCommit, commitA);
  }
  assert.equal(catalogHashFor(manifest.source, manifest.versions), manifest.catalogHash);
  assert.deepEqual((await readdir(outputDir)).sort(), ['index.json', 'snapshots']);
  // The production reader must accept exactly what the synchronizer publishes.
  const { createLedgerCatalog } = await import('../server/ledger-catalog.js');
  const catalog = createLedgerCatalog(outputDir);
  const listed = await catalog.list();
  assert.equal(listed.latestVersionId, manifest.latestVersionId);
  assert.equal(listed.versions.length, 4);
  const selected = await catalog.get(manifest.latestVersionId);
  assert.equal(selected.ledger.directives[0].text, '時刻付き。');
});

test('unchanged source bytes do not rewrite a manifest even when an unrelated upstream commit changes', async t => {
  const { outputDir } = await workspace(t);
  const files = { 'expert_directives_2026-12-08.json': validLedger() };
  const first = await syncLedgers(optionsFor(outputDir, githubFixture(files)));
  const before = await readFile(join(outputDir, 'index.json'), 'utf8');
  const second = await syncLedgers(optionsFor(outputDir, githubFixture(files, { commit: commitB })));
  assert.equal(second.changed, false);
  assert.equal(second.checkedSourceCommit, commitB);
  assert.equal(second.manifest.source.commitSha, commitA);
  assert.equal(second.manifest.catalogHash, first.manifest.catalogHash);
  assert.equal(await readFile(join(outputDir, 'index.json'), 'utf8'), before);
});

test('one invalid ledger rejects the whole refresh while retaining the previous live manifest and snapshots', async t => {
  const { outputDir } = await workspace(t);
  const original = { 'expert_directives_2026-12-07.json': validLedger() };
  await syncLedgers(optionsFor(outputDir, githubFixture(original)));
  const before = await readFile(join(outputDir, 'index.json'), 'utf8');
  const oldFiles = await readdir(join(outputDir, 'snapshots'));
  await assert.rejects(syncLedgers(optionsFor(outputDir, githubFixture({
    ...original,
    'expert_directives_2026-12-08.json': validLedger('This file is valid but must not be published yet.'),
    'expert_directives_2026-12-08_2.json': '{"directives":[]}',
  }))), /Invalid ledger/);
  assert.equal(await readFile(join(outputDir, 'index.json'), 'utf8'), before);
  assert.deepEqual(await readdir(join(outputDir, 'snapshots')), oldFiles);
});

test('HTTP errors, truncated listings and empty source directories never replace existing data', async t => {
  const { outputDir } = await workspace(t);
  const files = { 'expert_directives_2026-12-08.json': validLedger() };
  await syncLedgers(optionsFor(outputDir, githubFixture(files)));
  const before = await readFile(join(outputDir, 'index.json'), 'utf8');
  for (const fixture of [githubFixture(files, { status: 403 }), githubFixture(files, { truncated: true }), githubFixture({ 'expert_directives.json': validLedger() })]) {
    await assert.rejects(syncLedgers(optionsFor(outputDir, fixture)));
    assert.equal(await readFile(join(outputDir, 'index.json'), 'utf8'), before);
  }
});

test('Git blob and byte-count integrity is checked before trusting valid-looking JSON', async t => {
  const { outputDir } = await workspace(t);
  const files = { 'expert_directives_2026-12-08.json': validLedger() };
  const wrongSize = githubFixture(files, { mutateBlob: blob => ({ ...blob, size: blob.size + 1 }) });
  await assert.rejects(syncLedgers(optionsFor(outputDir, wrongSize)), /byte count mismatch/);
  const changedContent = githubFixture(files, { mutateBlob: blob => {
    const bytes = Buffer.from(blob.content, 'base64');
    bytes[0] = 0x5b;
    return { ...blob, content: bytes.toString('base64') };
  } });
  await assert.rejects(syncLedgers(optionsFor(outputDir, changedContent)), /blob hash mismatch/);
  await assert.rejects(stat(outputDir), { code: 'ENOENT' });
});

test('a missing immutable snapshot is safely restored; a corrupt existing snapshot is never overwritten', async t => {
  const { outputDir } = await workspace(t);
  const files = { 'expert_directives_2026-12-08.json': validLedger() };
  const first = await syncLedgers(optionsFor(outputDir, githubFixture(files)));
  const version = first.manifest.versions[0];
  const path = join(outputDir, version.file);
  await rm(path);
  const repaired = await syncLedgers(optionsFor(outputDir, githubFixture(files)));
  assert.equal(repaired.changed, false);
  assert.equal(repaired.repaired, true);
  assert.equal(sha256(await readFile(path)), version.sha256);
  const manifestBefore = await readFile(join(outputDir, 'index.json'), 'utf8');
  await writeFile(path, 'corrupt local file');
  await assert.rejects(syncLedgers(optionsFor(outputDir, githubFixture(files))), /Existing immutable snapshot/);
  assert.equal(await readFile(join(outputDir, 'index.json'), 'utf8'), manifestBefore);
  assert.equal(await readFile(path, 'utf8'), 'corrupt local file');
});

test('changed bytes receive a new immutable ID instead of replacing an existing local snapshot', async t => {
  const { outputDir } = await workspace(t);
  const filename = 'expert_directives_2026-12-08.json';
  const first = await syncLedgers(optionsFor(outputDir, githubFixture({ [filename]: validLedger('初回。') })));
  const second = await syncLedgers(optionsFor(outputDir, githubFixture({ [filename]: validLedger('変更。') }, { commit: commitB })));
  assert.equal(second.changed, true);
  assert.notEqual(first.manifest.versions[0].id, second.manifest.versions[0].id);
  assert.equal(await readFile(join(outputDir, first.manifest.versions[0].file), 'utf8'), validLedger('初回。'));
  assert.equal(await readFile(join(outputDir, second.manifest.versions[0].file), 'utf8'), validLedger('変更。'));
});

test('malformed dated names and untrusted output metadata fail closed', async t => {
  const { outputDir } = await workspace(t);
  await assert.rejects(syncLedgers(optionsFor(outputDir, githubFixture({ 'expert_directives_2026-12-32.json': validLedger() }))), /Invalid calendar date/);
  const files = { 'expert_directives_2026-12-08.json': validLedger() };
  await syncLedgers(optionsFor(outputDir, githubFixture(files)));
  const path = join(outputDir, 'index.json');
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  manifest.versions[0].file = '../../outside.json';
  await writeFile(path, JSON.stringify(manifest));
  const fixture = githubFixture(files);
  await assert.rejects(syncLedgers(optionsFor(outputDir, fixture)), /invalid version metadata/);
  assert.equal(fixture.calls.length, 0);
});

const fixedFilename = 'expert_directives.json';
const fixedOptions = (outputDir, fixture, extra = {}) => optionsFor(outputDir, fixture, {
  mode: 'fixed', filename: fixedFilename, now: () => new Date('2026-12-08T22:17:00.000Z'), ...extra,
});

test('fixed source configuration is explicit and dated remains the compatibility default', () => {
  assert.equal(getSyncOptionsFromEnv({}).mode, 'dated');
  const configured = getSyncOptionsFromEnv({
    LEDGER_SOURCE_MODE: 'fixed', LEDGER_SOURCE_FILE: 'current.json', LEDGER_DATA_DIR: 'persistent-ledgers',
  }, '/example/project');
  assert.equal(configured.mode, 'fixed');
  assert.equal(configured.filename, 'current.json');
  assert.equal(configured.outputDir, '/example/project/persistent-ledgers');
});

test('fixed source dry run assigns Japan capture date, sequence and content hash without writing', async t => {
  const { outputDir } = await workspace(t);
  const fixture = githubFixture({
    [fixedFilename]: validLedger(),
    'expert_directives_2026-99-99.json': 'unrelated file is ignored in fixed mode',
  });
  const result = await syncLedgers(fixedOptions(outputDir, fixture, { dryRun: true }));
  const [version] = result.manifest.versions;
  assert.equal(result.changed, true);
  assert.equal(result.manifest.source.mode, 'fixed');
  assert.equal(result.manifest.source.filename, fixedFilename);
  assert.equal(version.sequence, 1);
  assert.equal(version.capturedAt, '2026-12-08T22:17:00.000Z');
  assert.equal(version.date, '2026-12-09');
  assert.equal(version.dateKind, 'captured');
  assert.equal(version.filename, 'expert_directives_2026-12-09_071700.json');
  assert.equal(version.sourceFilename, fixedFilename);
  assert.equal(version.label, 'v0001 · 2026-12-09 07:17:00 JST（取得）');
  assert.match(version.contentSha256, /^[a-f0-9]{64}$/);
  assert.equal(fixture.calls.filter(call => call.url.includes('/git/blobs/')).length, 1);
  await assert.rejects(stat(outputDir), { code: 'ENOENT' });
});

test('unchanged JSON content keeps date and sequence, including formatting, BOM and object key order changes', async t => {
  const { outputDir } = await workspace(t);
  const original = validLedger();
  const first = await syncLedgers(fixedOptions(outputDir, githubFixture({ [fixedFilename]: original })));
  const manifestBefore = await readFile(join(outputDir, 'index.json'), 'utf8');
  const reverseKeys = value => {
    if (Array.isArray(value)) return value.map(reverseKeys);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reverseKeys(v)]));
    return value;
  };
  const reformatted = '\uFEFF' + JSON.stringify(reverseKeys(JSON.parse(original))) + '\n\n';
  const second = await syncLedgers(fixedOptions(outputDir, githubFixture({ [fixedFilename]: reformatted }, { commit: commitB }), {
    now: () => new Date('2026-12-09T22:17:00.000Z'),
  }));
  assert.equal(second.changed, false);
  assert.equal(second.checkedSourceCommit, commitB);
  assert.deepEqual(second.manifest, first.manifest);
  assert.equal(await readFile(join(outputDir, 'index.json'), 'utf8'), manifestBefore);
  assert.equal(await readFile(join(outputDir, first.manifest.versions[0].file), 'utf8'), original);
  assert.equal((await readdir(join(outputDir, 'snapshots'))).length, 1);
});

test('changed fixed contents append immutable versions even in the same second or when reverting to an older value', async t => {
  const { outputDir } = await workspace(t);
  const a = validLedger('最初の条件。'), b = validLedger('変更された条件。');
  const run = text => syncLedgers(fixedOptions(outputDir, githubFixture({ [fixedFilename]: text })));
  const first = await run(a);
  const second = await run(b);
  const third = await run(a);
  assert.equal(second.changed, true);
  assert.equal(third.changed, true);
  assert.deepEqual(third.manifest.versions.map(v => v.sequence), [3, 2, 1]);
  assert.equal(new Set(third.manifest.versions.map(v => v.id)).size, 3);
  assert.equal(third.manifest.versions[0].sha256, first.manifest.versions[0].sha256);
  assert.notEqual(third.manifest.versions[0].id, first.manifest.versions[0].id);
  assert.deepEqual(third.manifest.versions.slice(1), second.manifest.versions);
  for (const [i, expected] of [a, b, a].entries()) {
    assert.equal(await readFile(join(outputDir, third.manifest.versions[2 - i].file), 'utf8'), expected);
  }
  const { createLedgerCatalog } = await import('../server/ledger-catalog.js');
  const catalog = createLedgerCatalog(outputDir);
  const listed = await catalog.list();
  assert.equal(listed.versions.length, 3);
  assert.match(listed.versions[0].label, /^v0003/);
  assert.equal((await catalog.get(first.manifest.latestVersionId)).ledger.directives[0].text, '最初の条件。');
});

test('fixed snapshots preserve fictional additions, deletions, body edits and attribute edits as separate immutable versions', async t => {
  const { outputDir } = await workspace(t);
  const original = syntheticDirectives(3);
  const updated = [
    { ...original[0], text: '架空の本文を変更した試験指示。' },
    { ...original[2], scope: '更新された架空の適用範囲', topics: ['更新属性', '試験'] },
    syntheticDirectives(1, { start: 4 })[0],
  ];
  const capture = directives => syncLedgers(fixedOptions(
    outputDir,
    githubFixture({ [fixedFilename]: syntheticLedger(directives) }),
  ));
  const first = await capture(original);
  const second = await capture(updated);
  assert.equal(second.changed, true);
  assert.deepEqual(new Set(original.map(item => item.id)), new Set(['dir-0001', 'dir-0002', 'dir-0003']));
  assert.deepEqual(new Set(updated.map(item => item.id)), new Set(['dir-0001', 'dir-0003', 'dir-0004']));
  assert.equal(updated.find(item => item.id === 'dir-0001').text, '架空の本文を変更した試験指示。');
  assert.deepEqual(updated.find(item => item.id === 'dir-0003').topics, ['更新属性', '試験']);
  const oldSnapshot = await readFile(join(outputDir, first.manifest.versions[0].file), 'utf8');
  const newSnapshot = await readFile(join(outputDir, second.manifest.versions[0].file), 'utf8');
  assert.deepEqual(JSON.parse(oldSnapshot).directives, original);
  assert.deepEqual(JSON.parse(newSnapshot).directives, updated);
  assert.equal(second.manifest.versions.length, 2);
});

test('array order remains part of fixed-source content identity', async t => {
  const { outputDir } = await workspace(t);
  const data = JSON.parse(validLedger());
  data.directives[0].topics = ['A', 'B'];
  const first = await syncLedgers(fixedOptions(outputDir, githubFixture({ [fixedFilename]: JSON.stringify(data) })));
  data.directives[0].topics.reverse();
  const second = await syncLedgers(fixedOptions(outputDir, githubFixture({ [fixedFilename]: JSON.stringify(data) })));
  assert.equal(second.changed, true);
  assert.notEqual(second.manifest.versions[0].contentSha256, first.manifest.versions[0].contentSha256);
});

test('canonical comparison preserves empty and special JSON object keys without prototype assignment', async t => {
  const { outputDir } = await workspace(t);
  const data = JSON.parse(validLedger());
  data.sources = JSON.parse('{"__proto__":"original","":"empty key value","constructor":"memo"}');
  const first = await syncLedgers(fixedOptions(outputDir, githubFixture({ [fixedFilename]: JSON.stringify(data) })));
  data.sources = JSON.parse('{"constructor":"memo","":"empty key value","__proto__":"original"}');
  const unchanged = await syncLedgers(fixedOptions(outputDir, githubFixture({ [fixedFilename]: JSON.stringify(data) })));
  assert.equal(unchanged.changed, false);
  data.sources.__proto__ = 'changed';
  const changed = await syncLedgers(fixedOptions(outputDir, githubFixture({ [fixedFilename]: JSON.stringify(data) })));
  assert.equal(changed.changed, true);
  assert.notEqual(changed.manifest.versions[0].contentSha256, first.manifest.versions[0].contentSha256);
});

test('fixed source is rejected on GitHub Actions before source access or local writes, including dry runs', async t => {
  const { outputDir } = await workspace(t);
  const previous = process.env.GITHUB_ACTIONS;
  process.env.GITHUB_ACTIONS = 'true';
  try {
    for (const dryRun of [false, true]) {
      const fixture = githubFixture({ [fixedFilename]: validLedger() });
      await assert.rejects(syncLedgers(fixedOptions(outputDir, fixture, { dryRun })), /requires persistent local history/);
      assert.equal(fixture.calls.length, 0);
    }
    await assert.rejects(stat(outputDir), { code: 'ENOENT' });
  } finally {
    if (previous === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = previous;
  }
});

test('invalid or missing fixed source never changes existing manifest or snapshots', async t => {
  const { outputDir } = await workspace(t);
  await syncLedgers(fixedOptions(outputDir, githubFixture({ [fixedFilename]: validLedger() })));
  const before = await readFile(join(outputDir, 'index.json'), 'utf8');
  const filesBefore = await readdir(join(outputDir, 'snapshots'));
  for (const files of [{ [fixedFilename]: '{"directives":[]}' }, { other: validLedger() }]) {
    await assert.rejects(syncLedgers(fixedOptions(outputDir, githubFixture(files))), /Invalid ledger|not found/);
    assert.equal(await readFile(join(outputDir, 'index.json'), 'utf8'), before);
    assert.deepEqual(await readdir(join(outputDir, 'snapshots')), filesBefore);
  }
});

test('fixed history cannot be silently rebound to another source, file or dated mode', async t => {
  const { outputDir } = await workspace(t);
  await syncLedgers(fixedOptions(outputDir, githubFixture({ [fixedFilename]: validLedger() })));
  for (const extra of [{ repo: 'different/repo' }, { ref: 'different' }, { directory: 'other' }, { filename: 'other.json' }, { mode: 'dated' }]) {
    const fixture = githubFixture({ [fixedFilename]: validLedger('new data') });
    await assert.rejects(syncLedgers(fixedOptions(outputDir, fixture, extra)), /different source or mode/);
    assert.equal(fixture.calls.length, 0);
  }
});

test('fixed mode keeps previous dated history when the same source starts using the fixed file', async t => {
  const { outputDir } = await workspace(t);
  const original = await syncLedgers(optionsFor(outputDir, githubFixture({ 'expert_directives_2026-12-07.json': validLedger('日付のある履歴。') })));
  const fixed = await syncLedgers(fixedOptions(outputDir, githubFixture({ [fixedFilename]: validLedger('固定ファイル。') })));
  assert.equal(fixed.manifest.versions.length, 2);
  assert.equal(fixed.manifest.versions[0].sequence, 1);
  assert.deepEqual(fixed.manifest.versions[1], original.manifest.versions[0]);
  const repeat = await syncLedgers(fixedOptions(outputDir, githubFixture({ [fixedFilename]: validLedger('固定ファイル。') })));
  assert.equal(repeat.changed, false);
  assert.equal(repeat.manifest.versions.length, 2);
});

test('missing or corrupt historical snapshots stop fixed sync before any upstream read', async t => {
  const { outputDir } = await workspace(t);
  const oldBytes = validLedger('履歴。');
  const first = await syncLedgers(fixedOptions(outputDir, githubFixture({ [fixedFilename]: oldBytes })));
  await syncLedgers(fixedOptions(outputDir, githubFixture({ [fixedFilename]: validLedger('最新。') })));
  const before = await readFile(join(outputDir, 'index.json'), 'utf8');
  const oldPath = join(outputDir, first.manifest.versions[0].file);
  await rm(oldPath);
  let fixture = githubFixture({ [fixedFilename]: validLedger('次の内容。') });
  await assert.rejects(syncLedgers(fixedOptions(outputDir, fixture)), /Missing historical ledger snapshot/);
  assert.equal(fixture.calls.length, 0);
  await writeFile(oldPath, 'corrupt');
  fixture = githubFixture({ [fixedFilename]: validLedger('次の内容。') });
  await assert.rejects(syncLedgers(fixedOptions(outputDir, fixture)), /Historical ledger snapshot integrity/);
  assert.equal(fixture.calls.length, 0);
  assert.equal(await readFile(join(outputDir, 'index.json'), 'utf8'), before);
  await writeFile(oldPath, oldBytes);
  assert.equal((await syncLedgers(fixedOptions(outputDir, fixture))).manifest.versions.length, 3);
});

test('a lost index cannot silently reset fixed sequence and discard historical snapshots', async t => {
  const { outputDir } = await workspace(t);
  await syncLedgers(fixedOptions(outputDir, githubFixture({ [fixedFilename]: validLedger() })));
  await rm(join(outputDir, 'index.json'));
  const fixture = githubFixture({ [fixedFilename]: validLedger('changed') });
  await assert.rejects(syncLedgers(fixedOptions(outputDir, fixture)), /snapshots have no index/);
  assert.equal(fixture.calls.length, 0);
  await assert.rejects(stat(join(outputDir, 'index.json')), { code: 'ENOENT' });
});

test('fixed canonical hash is verified against stored bytes, not merely trusted from the manifest', async t => {
  const { outputDir } = await workspace(t);
  await syncLedgers(fixedOptions(outputDir, githubFixture({ [fixedFilename]: validLedger() })));
  const index = join(outputDir, 'index.json');
  const manifest = JSON.parse(await readFile(index, 'utf8'));
  manifest.versions[0].contentSha256 = '0'.repeat(64);
  manifest.catalogHash = catalogHashFor(manifest.source, manifest.versions);
  await writeFile(index, JSON.stringify(manifest));
  const fixture = githubFixture({ [fixedFilename]: validLedger() });
  await assert.rejects(syncLedgers(fixedOptions(outputDir, fixture)), /content metadata does not match/);
  assert.equal(fixture.calls.length, 0);
});

test('overlapping local writers cannot both allocate a version and the lock is released afterwards', async t => {
  const { outputDir } = await workspace(t);
  const fixture = githubFixture({ [fixedFilename]: validLedger() });
  let signalStarted, release;
  const started = new Promise(resolve => { signalStarted = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  let firstFetch = true;
  const fetchImpl = async (...args) => {
    if (firstFetch) { firstFetch = false; signalStarted(); await hold; }
    return fixture.fetchImpl(...args);
  };
  const first = syncLedgers(fixedOptions(outputDir, fixture, { fetchImpl }));
  await started;
  try {
    await assert.rejects(syncLedgers(fixedOptions(outputDir, fixture)), /already running or its lock remains/);
  } finally { release(); }
  assert.equal((await first).manifest.versions.length, 1);
  const second = await syncLedgers(fixedOptions(outputDir, githubFixture({ [fixedFilename]: validLedger('変更。') })));
  assert.deepEqual(second.manifest.versions.map(v => v.sequence), [2, 1]);
});
