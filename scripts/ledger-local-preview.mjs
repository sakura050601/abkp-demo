#!/usr/bin/env node
/** Local-only catalog bootstrap for existing snapshots; never fetches or copies ledger data. */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { link, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseLocalPreviewLedger } from '../shared/directives.js';
import { canonicalJson, sha256 } from '../shared/ledger-version-contract.js';

const SOURCE = Object.freeze({ repository: 'abist-co-ltd/catia-agent-pipeline', path: 'resources/expert_directives.json', ref: 'main' });
const HISTORICAL_FILE = 'expert_directives_historical.json';
const DATED_PATTERN = /^expert_directives_(\d{8})_(\d{2})\.json$/;

export function resolveOriginalRepositoryRoot({ cwd = process.cwd(), execFileSyncImpl = execFileSync } = {}) {
  const worktreeOutput = execFileSyncImpl('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const commonOutput = execFileSyncImpl('git', ['rev-parse', '--git-common-dir'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  if (!worktreeOutput) throw new Error('Git worktree root is unavailable; cannot locate original repository.');
  if (!commonOutput) throw new Error('Git common directory is unavailable; cannot locate original repository.');
  const commonDir = resolve(worktreeOutput, commonOutput);
  if (basename(commonDir) !== '.git') throw new Error('Git common directory does not identify a repository root.');
  return dirname(commonDir);
}

function parseDatedName(filename) {
  const match = DATED_PATTERN.exec(filename);
  if (!match) return null;
  const [, compactDate, suffix] = match;
  const date = `${compactDate.slice(0, 4)}-${compactDate.slice(4, 6)}-${compactDate.slice(6, 8)}`;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date || Number(suffix) < 1) throw new Error(`Invalid local snapshot filename: ${filename}`);
  return { filename, capturedDate: date, daySequence: Number(suffix) };
}

function recordMap(records) {
  return new Map(records.map(record => [record.id, record]));
}

function diffCounts(beforeRecords, afterRecords) {
  const before = recordMap(beforeRecords), after = recordMap(afterRecords);
  let added = 0, removed = 0, modified = 0, unchanged = 0;
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    if (!before.has(id)) added++;
    else if (!after.has(id)) removed++;
    else if (canonicalJson(before.get(id)) !== canonicalJson(after.get(id))) modified++;
    else unchanged++;
  }
  return { added, removed, modified, unchanged };
}

function summarizeLedger(parsed) {
  const projectIds = new Set();
  let unclassifiedRecordCount = 0;
  for (const record of parsed.directives) {
    if (typeof record.project_id === 'string' && record.project_id.trim()) projectIds.add(record.project_id);
    else unclassifiedRecordCount++;
  }
  return { recordCount: parsed.directives.length, sourceProjectCount: projectIds.size, unclassifiedRecordCount };
}

function gitBlobSha(bytes) {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function safeChild(root, path) {
  const absolute = resolve(root, path);
  const rel = relative(root, absolute);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('Local preview path escapes original repository root.');
  return absolute;
}

async function verifyCatalogFileExcluded(repoRoot, catalogPath, execFileSyncImpl) {
  const relativeCatalog = relative(repoRoot, catalogPath).split(sep).join('/');
  try {
    execFileSyncImpl('git', ['check-ignore', '--quiet', '--no-index', '--', relativeCatalog], { cwd: repoRoot, stdio: 'ignore' });
  } catch { throw new Error('Local preview catalog path is not excluded by .gitignore.'); }
  try {
    execFileSyncImpl('git', ['ls-files', '--error-unmatch', '--', relativeCatalog], { cwd: repoRoot, stdio: 'ignore' });
    throw new Error('Local preview catalog path is already tracked; refusing to write.');
  } catch (error) {
    if (error.message?.includes('already tracked')) throw error;
  }
  const dockerIgnore = await readFile(join(repoRoot, '.dockerignore'), 'utf8').catch(() => '');
  if (!dockerIgnore.split(/\r?\n/).some(line => line.trim() === '**')) throw new Error('Docker build context does not deny all paths; refusing local preview catalog write.');
}

function catalogHash(catalog) {
  const { catalogHash: ignored, ...identity } = catalog;
  return sha256(canonicalJson(identity));
}

async function loadAndVerifySnapshots(snapshotsDir) {
  const entries = await readdir(snapshotsDir, { withFileTypes: true });
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name === HISTORICAL_FILE) candidates.push({ filename: entry.name, captureKind: 'historical', capturedDate: null, daySequence: null });
    else {
      const dated = parseDatedName(entry.name);
      if (dated) candidates.push({ ...dated, captureKind: 'dated' });
      else if (entry.name.startsWith('expert_directives_') && entry.name.endsWith('.json')) throw new Error(`Unsupported local snapshot filename: ${entry.name}`);
    }
  }
  candidates.sort((a, b) => Number(a.captureKind !== 'historical') - Number(b.captureKind !== 'historical')
    || (a.capturedDate || '').localeCompare(b.capturedDate || '') || (a.daySequence || 0) - (b.daySequence || 0));
  if (!candidates.some(item => item.captureKind === 'historical') || !candidates.some(item => item.captureKind === 'dated')) throw new Error('Local preview requires the historical snapshot and at least one dated snapshot.');
  const snapshots = [];
  for (const candidate of candidates) {
    const bytes = await readFile(join(snapshotsDir, candidate.filename));
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const parsed = parseLocalPreviewLedger(text);
    const counts = summarizeLedger(parsed);
    snapshots.push({ ...candidate, bytes, parsed, rawSha256: sha256(bytes), contentSha256: sha256(canonicalJson(parsed)), sourceBlobSha: gitBlobSha(bytes), ...counts });
  }
  return snapshots;
}

function buildCatalog(snapshots, { previous, initializedAt = new Date().toISOString() } = {}) {
  const versions = [], contentIndexes = new Map();
  for (const source of snapshots) {
    let version = contentIndexes.get(source.contentSha256);
    if (version) {
      version.sourceFiles.push({ filename: source.filename, rawSha256: source.rawSha256, sourceBlobSha: source.sourceBlobSha, integrity: { rawSha256: true, sourceBlobSha: true, contentSha256: true, recordIdsUnique: true } });
      continue;
    }
    const prior = versions.at(-1);
    version = {
      versionId: `localpv_${source.contentSha256}`,
      filename: source.filename,
      captureKind: source.captureKind,
      capturedAt: null,
      capturedDate: source.capturedDate,
      source: { ...SOURCE, sourceCommit: null, sourceBlobSha: source.sourceBlobSha, sourceCommitStatus: 'not-present-in-local-snapshot-metadata' },
      rawSha256: source.rawSha256,
      contentSha256: source.contentSha256,
      recordCount: source.recordCount,
      sourceProjectCount: source.sourceProjectCount,
      unclassifiedRecordCount: source.unclassifiedRecordCount,
      previousVersionId: prior?.versionId || null,
      diffCounts: prior ? diffCounts(prior._records, source.parsed.directives) : { added: 0, removed: 0, modified: 0, unchanged: 0 },
      integrity: { rawSha256: true, sourceBlobSha: true, contentSha256: true, recordIdsUnique: true },
      sourceFiles: [{ filename: source.filename, rawSha256: source.rawSha256, sourceBlobSha: source.sourceBlobSha, integrity: { rawSha256: true, sourceBlobSha: true, contentSha256: true, recordIdsUnique: true } }],
      _records: source.parsed.directives,
    };
    versions.push(version);
    contentIndexes.set(source.contentSha256, version);
  }
  const latestSource = snapshots.at(-1);
  const latestVersionId = contentIndexes.get(latestSource.contentSha256).versionId;
  const publicVersions = versions.map(({ _records: ignored, ...version }) => version);
  const result = {
    schemaVersion: 1,
    format: 'abkp-local-preview-catalog',
    initializedAt: previous?.initializedAt || initializedAt,
    source: { ...SOURCE, acquisitionMode: 'existing-local-snapshots' },
    latestVersionId,
    versions: publicVersions,
  };
  result.catalogHash = catalogHash(result);
  return result;
}

async function validatePreviousCatalog(catalogPath, snapshots) {
  let previous;
  try { previous = JSON.parse(await readFile(catalogPath, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw new Error('Existing local preview catalog is malformed; refusing replacement.'); }
  if (previous?.schemaVersion !== 1 || previous.format !== 'abkp-local-preview-catalog' || !Array.isArray(previous.versions) || catalogHash(previous) !== previous.catalogHash) throw new Error('Existing local preview catalog failed integrity validation.');
  const current = new Map(snapshots.map(snapshot => [snapshot.filename, snapshot]));
  for (const version of previous.versions) {
    const sources = Array.isArray(version.sourceFiles) ? version.sourceFiles : [{ filename: version.filename, rawSha256: version.rawSha256, sourceBlobSha: version.source?.sourceBlobSha }];
    for (const source of sources) {
      const now = current.get(source.filename);
      if (!now || now.rawSha256 !== source.rawSha256 || now.sourceBlobSha !== source.sourceBlobSha) throw new Error('A catalogued immutable source snapshot is missing or changed; refusing replacement.');
    }
  }
  return previous;
}

async function writeCatalogAtomically(catalogPath, catalog) {
  const nextBytes = Buffer.from(`${JSON.stringify(catalog, null, 2)}\n`);
  let currentBytes;
  try { currentBytes = await readFile(catalogPath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (currentBytes && currentBytes.equals(nextBytes)) return false;
  const stagingPath = join(dirname(catalogPath), `.catalog-${process.pid}-${Date.now()}.tmp`);
  let handle;
  try {
    handle = await open(stagingPath, 'wx', 0o600);
    await handle.writeFile(nextBytes); await handle.sync(); await handle.close(); handle = null;
    if (currentBytes) await rename(stagingPath, catalogPath);
    else {
      try { await link(stagingPath, catalogPath); }
      catch (error) { if (error.code !== 'EEXIST') throw error; throw new Error('Local preview catalog appeared concurrently; refusing overwrite.'); }
      await rm(stagingPath, { force: true });
    }
    const directory = await open(dirname(catalogPath), 'r');
    try { await directory.sync(); } finally { await directory.close(); }
    return true;
  } finally {
    if (handle) await handle.close().catch(() => {});
    await rm(stagingPath, { force: true });
  }
}

export async function initializeLocalPreview({ repoRoot, snapshotsDir, catalogPath, now = () => new Date().toISOString(), execFileSyncImpl = execFileSync, requireIgnoredCatalog = true } = {}) {
  const root = resolve(repoRoot || resolveOriginalRepositoryRoot());
  const sourceDir = safeChild(root, snapshotsDir || 'resources/ledgers/snapshots');
  const outputPath = safeChild(root, catalogPath || 'resources/ledgers/snapshots/.local-preview/catalog.json');
  if (!outputPath.startsWith(`${sourceDir}${sep}`)) throw new Error('Local preview catalog must live inside the ignored snapshots tree.');
  if (requireIgnoredCatalog) await verifyCatalogFileExcluded(root, outputPath, execFileSyncImpl);
  const snapshots = await loadAndVerifySnapshots(sourceDir);
  await mkdir(dirname(outputPath), { recursive: true });
  const lockPath = `${outputPath}.lock`;
  try { await mkdir(lockPath, { mode: 0o700 }); }
  catch (error) { if (error.code === 'EEXIST') throw new Error('Local preview catalog initialization is already running.'); throw error; }
  try {
    await writeFile(join(lockPath, 'owner.json'), JSON.stringify({ pid: process.pid, startedAt: now() }), { flag: 'wx', mode: 0o600 });
    const previous = await validatePreviousCatalog(outputPath, snapshots);
    const catalog = buildCatalog(snapshots, { previous, initializedAt: now() });
    const changed = await writeCatalogAtomically(outputPath, catalog);
    return { changed, catalog, metrics: { sourceBytes: snapshots.reduce((sum, snapshot) => sum + snapshot.bytes.length, 0), versionCount: catalog.versions.length, recordCount: snapshots.at(-1).recordCount } };
  } finally { await rm(lockPath, { recursive: true, force: true }); }
}

async function main() {
  const { values } = parseArgs({ options: { 'init-local-preview': { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h' } } });
  if (values.help || !values['init-local-preview']) {
    console.log('Usage: node scripts/ledger-local-preview.mjs --init-local-preview');
    return;
  }
  const result = await initializeLocalPreview();
  console.log(JSON.stringify({ changed: result.changed, latestVersionId: result.catalog.latestVersionId, versions: result.catalog.versions.length, recordCount: result.metrics.recordCount, catalogHash: result.catalog.catalogHash }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(`Local preview initialization failed: ${error.message}`); process.exitCode = 1; });
}
