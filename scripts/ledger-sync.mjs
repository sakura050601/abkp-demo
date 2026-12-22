#!/usr/bin/env node
/** Fetch immutable ledger snapshots. This never writes project/approval state. */
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { MAX_LEDGER_BYTES, parseLedger, parseLedgerV2 } from '../shared/directives.js';
import { LEDGER_V2_SOURCE, catalogHashForV2, contentSha256, projectDirectivesFromSource, sha256, validateFixedSourceEnvelope, validateManifestV2, versionIdFor } from '../shared/ledger-version-contract.js';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const apiOrigin = 'https://api.github.com';
const MAX_VERSIONS = 10000;

// parseLedger validates the complete object before this runs. Object order and
// whitespace do not change content identity; array order and all values do.
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function contentHashFor(text) {
  return hash(canonicalJson(JSON.parse(text.replace(/^\uFEFF/, ''))));
}

function captureMetadata(capturedAt, sequence, sha256) {
  const instant = new Date(capturedAt);
  if (!Number.isFinite(instant.getTime()) || instant.toISOString() !== capturedAt
    || !/^\d{4}-/.test(capturedAt) || !Number.isSafeInteger(sequence) || sequence < 1) {
    throw new Error('Invalid capture timestamp or sequence.');
  }
  const local = new Date(instant.getTime() + 9 * 60 * 60 * 1000).toISOString();
  const date = local.slice(0, 10), clock = local.slice(11, 19);
  const serial = String(sequence).padStart(4, '0');
  return {
    id: `ledger_v${serial}_${date}_${clock.replace(/:/g, '')}_${sha256.slice(0, 16)}`,
    filename: `expert_directives_${date}_${clock.replace(/:/g, '')}.json`,
    label: `v${serial} · ${date} ${clock} JST（取得）`,
    date,
  };
}

export function parseDatedLedgerFilename(filename) {
  if (typeof filename !== 'string' || !/^expert_directives_.*\.json$/.test(filename)) return null;
  const match = /^expert_directives_(\d{4}-\d{2}-\d{2})(?:_(\d{1,6}))?\.json$/.exec(filename);
  if (!match) throw new Error(`Invalid dated ledger filename: ${filename}`);
  const [, date, suffix] = match;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error(`Invalid calendar date in ledger filename: ${filename}`);
  }
  let label = date;
  if (suffix?.length === 6) {
    if (Number(suffix.slice(0, 2)) > 23 || Number(suffix.slice(2, 4)) > 59 || Number(suffix.slice(4)) > 59) {
      throw new Error(`Invalid HHmmss suffix in ledger filename: ${filename}`);
    }
    label += ` ${suffix.slice(0, 2)}:${suffix.slice(2, 4)}:${suffix.slice(4)}`;
  } else if (suffix) {
    if (Number(suffix) < 1) throw new Error(`Sequence suffix must be positive: ${filename}`);
    label += ` #${Number(suffix)}`;
  }
  return { filename, date, suffix: suffix || '', label, order: Number(suffix || 0), hasSuffix: Boolean(suffix) };
}

function compareDatedFiles(a, b) {
  return b.date.localeCompare(a.date) || b.order - a.order || Number(b.hasSuffix) - Number(a.hasSuffix)
    || b.filename.localeCompare(a.filename);
}

function validateOptions(options) {
  const repo = options.repo || 'abist-co-ltd/catia-agent-pipeline';
  const ref = options.ref || 'main';
  const directory = options.directory || 'resources';
  const mode = options.mode || 'dated';
  const filename = options.filename || 'expert_directives.json';
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error('LEDGER_SOURCE_REPO must be owner/repository.');
  if (typeof ref !== 'string' || !ref.trim() || ref.length > 255 || /[\x00-\x20\x7f]/.test(ref)) throw new Error('Invalid LEDGER_SOURCE_REF.');
  if (typeof directory !== 'string' || directory.split('/').some(part => !/^[A-Za-z0-9_.-]+$/.test(part) || ['.', '..'].includes(part))) {
    throw new Error('LEDGER_SOURCE_DIR must be a relative repository directory.');
  }
  if (!['dated', 'fixed'].includes(mode)) throw new Error('LEDGER_SOURCE_MODE must be dated or fixed.');
  if (typeof filename !== 'string' || filename.length > 200 || !/^[A-Za-z0-9][A-Za-z0-9_.-]*\.json$/.test(filename)) {
    throw new Error('LEDGER_SOURCE_FILE must be one JSON filename, without a directory.');
  }
  if (!options.token || typeof options.token !== 'string' || /[\r\n]/.test(options.token)) {
    throw new Error('Set LEDGER_SOURCE_TOKEN to a source-repository read-only token.');
  }
  return { ...options, repo, ref, directory, mode, filename, outputDir: resolve(options.outputDir || join(projectRoot, 'resources/ledgers')) };
}

export function getSyncOptionsFromEnv(env = process.env, baseDir = projectRoot) {
  const output = env.LEDGER_DATA_DIR || 'resources/ledgers';
  return {
    repo: env.LEDGER_SOURCE_REPO || 'abist-co-ltd/catia-agent-pipeline',
    ref: env.LEDGER_SOURCE_REF || 'main',
    directory: env.LEDGER_SOURCE_DIR || 'resources',
    mode: env.LEDGER_SOURCE_MODE || 'dated',
    filename: env.LEDGER_SOURCE_FILE || 'expert_directives.json',
    outputDir: isAbsolute(output) ? output : resolve(baseDir, output),
    token: env.LEDGER_SOURCE_TOKEN,
  };
}

function createGithubReader({ token, fetchImpl = globalThis.fetch }) {
  return async path => {
    let response;
    try {
      response = await fetchImpl(`${apiOrigin}${path}`, {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'abkp-ledger-sync',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new Error('GitHub source request failed or timed out; existing ledger data was not replaced.');
    }
    if (!response.ok) {
      throw new Error(`GitHub source request returned HTTP ${response.status}; check source access, ref and API quota.`);
    }
    try { return await response.json(); }
    catch { throw new Error('GitHub returned an invalid JSON API response.'); }
  };
}

async function readManifest(outputDir) {
  let text;
  try { text = await readFile(join(outputDir, 'index.json'), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  let manifest;
  try { manifest = JSON.parse(text); }
  catch { throw new Error('Existing ledger index.json is invalid; refusing to overwrite it.'); }
  if (manifest.schemaVersion !== 1 || !/^[a-f0-9]{64}$/.test(manifest.catalogHash || '') || !Array.isArray(manifest.versions)
    || !manifest.source || typeof manifest.source.repo !== 'string' || typeof manifest.source.ref !== 'string'
    || typeof manifest.source.directory !== 'string'
    || (manifest.source.mode !== undefined && manifest.source.mode !== 'fixed')
    || !manifest.versions.length || manifest.versions.length > MAX_VERSIONS) {
    throw new Error('Existing ledger manifest has an unsupported schema; refusing to overwrite it.');
  }
  if (manifest.source.mode === 'fixed'
    && (typeof manifest.source.filename !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*\.json$/.test(manifest.source.filename))) {
    throw new Error('Existing ledger manifest contains invalid fixed source metadata.');
  }
  const ids = new Set();
  let lastSequence = Infinity;
  let datedHistoryStarted = false;
  for (const version of manifest.versions) {
    if (!/^[A-Za-z0-9._-]+$/.test(version.id || '') || ids.has(version.id)
      || version.file !== `snapshots/${version.id}.json` || !/^[a-f0-9]{64}$/.test(version.sha256 || '')
      || !shaPattern.test(version.gitBlobSha || '') || !shaPattern.test(version.sourceCommit || '')
      || !Number.isSafeInteger(version.directiveCount) || version.directiveCount < 1 || version.directiveCount > 500
      || !Number.isSafeInteger(version.bytes) || version.bytes < 1 || version.bytes > MAX_LEDGER_BYTES) {
      throw new Error('Existing ledger manifest contains invalid version metadata; refusing to overwrite it.');
    }
    if (version.sequence !== undefined || version.capturedAt !== undefined) {
      if (manifest.source.mode !== 'fixed' || datedHistoryStarted
        || version.dateKind !== 'captured' || version.sourceFilename !== manifest.source.filename
        || !/^[a-f0-9]{64}$/.test(version.contentSha256 || '') || version.sequence >= lastSequence) {
        throw new Error('Existing ledger manifest contains invalid capture metadata; refusing to overwrite it.');
      }
      const expected = captureMetadata(version.capturedAt, version.sequence, version.sha256);
      if (Object.keys(expected).some(key => version[key] !== expected[key])) {
        throw new Error('Existing ledger manifest contains invalid capture metadata; refusing to overwrite it.');
      }
      lastSequence = version.sequence;
    } else {
      datedHistoryStarted = true;
      const dated = parseDatedLedgerFilename(version.filename);
      if (!dated || dated.date !== version.date || dated.label !== version.label) {
        throw new Error('Existing ledger manifest contains invalid date metadata; refusing to overwrite it.');
      }
    }
    ids.add(version.id);
  }
  if (manifest.latestVersionId !== manifest.versions[0]?.id || catalogHashFor(manifest.source, manifest.versions) !== manifest.catalogHash) {
    throw new Error('Existing ledger manifest integrity check failed; refusing to overwrite it.');
  }
  return manifest;
}

async function collectSourceFiles(readGithub, options) {
  const repositoryPath = `/repos/${options.repo.split('/').map(encodeURIComponent).join('/')}`;
  const commit = await readGithub(`${repositoryPath}/commits/${encodeURIComponent(options.ref)}`);
  const commitSha = commit?.sha;
  let treeSha = commit?.commit?.tree?.sha;
  if (!shaPattern.test(commitSha || '') || !shaPattern.test(treeSha || '')) throw new Error('GitHub did not return a fixed commit and tree.');
  const readTree = async sha => {
    const result = await readGithub(`${repositoryPath}/git/trees/${sha}`);
    if (result.truncated || !Array.isArray(result.tree)) throw new Error('GitHub tree listing is incomplete; no ledger files were replaced.');
    return result.tree;
  };
  for (const segment of options.directory.split('/')) {
    const tree = await readTree(treeSha);
    const next = tree.find(entry => entry.path === segment && entry.type === 'tree');
    if (!next || !shaPattern.test(next.sha || '')) throw new Error(`Source directory does not exist at the resolved commit: ${options.directory}`);
    treeSha = next.sha;
  }
  const tree = await readTree(treeSha);
  const files = [];
  for (const entry of tree) {
    const selected = options.mode === 'fixed'
      ? (entry.path === options.filename ? { filename: entry.path } : null)
      : parseDatedLedgerFilename(entry.path);
    if (!selected) continue;
    if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode) || !shaPattern.test(entry.sha || '')) {
      throw new Error(`Ledger must be a regular file: ${entry.path}`);
    }
    const maxBytes = options.maxBytes || MAX_LEDGER_BYTES;
    if (!Number.isSafeInteger(entry.size) || entry.size < 1 || entry.size > maxBytes) {
      throw new Error(`Ledger file is empty or exceeds the parser limit (${maxBytes} bytes): ${entry.path}`);
    }
    files.push({ ...selected, blobSha: entry.sha, size: entry.size });
  }
  if (!files.length) throw new Error(options.mode === 'fixed'
    ? `Fixed source ledger was not found: ${options.filename}; existing ledger data was not replaced.`
    : 'No dated ledger JSON files were found; existing ledger data was not replaced.');
  if (options.mode === 'dated') files.sort(compareDatedFiles);
  return { commitSha, files, repositoryPath };
}

async function fetchSnapshot(readGithub, repositoryPath, entry) {
  const blob = await readGithub(`${repositoryPath}/git/blobs/${entry.blobSha}`);
  if (blob.encoding !== 'base64' || typeof blob.content !== 'string' || blob.sha !== entry.blobSha) {
    throw new Error(`Invalid GitHub blob response for ${entry.filename}`);
  }
  const base64 = blob.content.replace(/[\r\n]/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64) || base64.length % 4 !== 0) {
    throw new Error(`Invalid base64 data for ${entry.filename}`);
  }
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length !== entry.size || bytes.length > MAX_LEDGER_BYTES || blob.size !== bytes.length) {
    throw new Error(`Source byte count mismatch for ${entry.filename}`);
  }
  const gitHash = createHash(entry.blobSha.length === 40 ? 'sha1' : 'sha256')
    .update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  if (gitHash !== entry.blobSha) throw new Error(`Source blob hash mismatch for ${entry.filename}`);
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new Error(`Ledger file must be UTF-8: ${entry.filename}`); }
  let ledger;
  try { ledger = parseLedger(text); }
  catch (error) { throw new Error(`Invalid ledger ${entry.filename}: ${error.message}`); }
  return { bytes, sha256: hash(bytes), contentSha256: contentHashFor(text), directiveCount: ledger.directives.length };
}

/** Stable across unrelated upstream commits and repeat downloads. */
export function catalogHashFor(source, versions) {
  const identity = { repo: source.repo, ref: source.ref, directory: source.directory };
  if (source.mode === 'fixed') Object.assign(identity, { mode: 'fixed', filename: source.filename });
  return hash(JSON.stringify({
    source: identity,
    versions: versions.map(version => {
      const { id, filename, sha256, gitBlobSha, directiveCount, bytes } = version;
      const identity = { id, filename, sha256, gitBlobSha, directiveCount, bytes };
      if (version.sequence !== undefined) {
        const { sequence, capturedAt, dateKind, sourceFilename, contentSha256 } = version;
        Object.assign(identity, { sequence, capturedAt, dateKind, sourceFilename, contentSha256 });
      }
      return identity;
    }),
  }));
}

async function snapshotIsValid(path, expectedHash) {
  try { return hash(await readFile(path)) === expectedHash; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function publishSnapshots(outputDir, manifest, snapshots) {
  // Publish immutable files first, then atomically switch the sole live pointer.
  // A failed download/validation never reaches this function. A later write failure
  // can leave unreferenced immutable files, but never a partially replaced index.
  await mkdir(outputDir, { recursive: true });
  await mkdir(join(outputDir, 'snapshots'), { recursive: true });
  const staging = join(outputDir, `.sync-${randomUUID()}`);
  await mkdir(staging);
  try {
    for (const version of manifest.versions) {
      const finalPath = join(outputDir, version.file);
      if (await snapshotIsValid(finalPath, version.sha256)) continue;
      let exists = false;
      try { await readFile(finalPath); exists = true; } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (exists) throw new Error(`Existing immutable snapshot does not match its hash: ${version.id}`);
      const stagedPath = join(staging, `${version.id}.json`);
      await writeFile(stagedPath, snapshots.get(version.id), { flag: 'wx', mode: 0o600 });
      try { await copyFile(stagedPath, finalPath, constants.COPYFILE_EXCL); }
      catch (error) {
        if (error.code !== 'EEXIST' || !(await snapshotIsValid(finalPath, version.sha256))) throw error;
      }
    }
    const stagedManifest = join(staging, 'index.json');
    await writeFile(stagedManifest, `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(stagedManifest, join(outputDir, 'index.json'));
  } finally { await rm(staging, { recursive: true, force: true }); }
}

function assertSameSource(previous, options) {
  if (!previous) return;
  const source = previous.source;
  if (['repo', 'ref', 'directory'].some(key => source[key] !== options[key])
    || (source.mode === 'fixed' && (options.mode !== 'fixed' || source.filename !== options.filename))) {
    throw new Error('Existing ledger history belongs to a different source or mode; use a separate output directory.');
  }
}

async function verifyFixedHistory(outputDir, previous) {
  if (!previous) {
    let files = [];
    try { files = await readdir(join(outputDir, 'snapshots')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (files.length) throw new Error('Existing ledger snapshots have no index.json; restore the history before synchronizing.');
    return;
  }
  // A fixed source no longer contains its old states. Never silently forget or
  // rebuild history from today's source when a persistent local file is lost.
  for (const version of previous.versions) {
    let bytes;
    try { bytes = await readFile(join(outputDir, version.file)); }
    catch (error) {
      if (error.code === 'ENOENT') throw new Error(`Missing historical ledger snapshot: ${version.id}; restore the persistent history first.`);
      throw error;
    }
    if (bytes.length !== version.bytes || hash(bytes) !== version.sha256) {
      throw new Error(`Historical ledger snapshot integrity check failed: ${version.id}`);
    }
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const ledger = parseLedger(text);
    if (ledger.directives.length !== version.directiveCount
      || (version.contentSha256 && version.contentSha256 !== contentHashFor(text))) {
      throw new Error(`Historical ledger content metadata does not match its snapshot: ${version.id}`);
    }
  }
}

async function syncWithOptions(options) {
  const previous = await readManifest(options.outputDir);
  assertSameSource(previous, options);
  if (options.mode === 'fixed') await verifyFixedHistory(options.outputDir, previous);
  const readGithub = createGithubReader(options);
  const { commitSha, files, repositoryPath } = await collectSourceFiles(readGithub, options);
  const snapshots = new Map();
  const versions = [];
  if (options.mode === 'fixed') {
    const entry = files[0];
    const snapshot = await fetchSnapshot(readGithub, repositoryPath, entry);
    const latestCapture = previous?.versions.find(version => version.sequence !== undefined);
    if (latestCapture?.contentSha256 === snapshot.contentSha256) {
      return {
        changed: false, repaired: false, repairNeeded: false, dryRun: Boolean(options.dryRun),
        outputDir: options.outputDir, manifest: previous, checkedSourceCommit: commitSha,
      };
    }
    if ((previous?.versions.length || 0) >= MAX_VERSIONS) {
      throw new Error(`Ledger history has reached ${MAX_VERSIONS} versions; archive it before creating another version.`);
    }
    const capturedAt = new Date(options.now ? options.now() : Date.now()).toISOString();
    const sequence = (latestCapture?.sequence || 0) + 1;
    const metadata = captureMetadata(capturedAt, sequence, snapshot.sha256);
    versions.push({
      ...metadata, file: `snapshots/${metadata.id}.json`, sha256: snapshot.sha256,
      contentSha256: snapshot.contentSha256, gitBlobSha: entry.blobSha, sourceCommit: commitSha,
      directiveCount: snapshot.directiveCount, bytes: snapshot.bytes.length,
      sequence, capturedAt, dateKind: 'captured', sourceFilename: options.filename,
    }, ...(previous?.versions || []));
    snapshots.set(metadata.id, snapshot.bytes);
  }
  // Bound concurrency while obtaining every matching file from one fixed commit.
  for (let offset = 0; options.mode === 'dated' && offset < files.length; offset += 4) {
    const batch = files.slice(offset, offset + 4);
    const fetched = await Promise.allSettled(batch.map(entry => fetchSnapshot(readGithub, repositoryPath, entry)));
    const failure = fetched.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
    for (let i = 0; i < batch.length; i++) {
      const entry = batch[i], snapshot = fetched[i].value;
      const id = `ledger_${entry.date}${entry.suffix ? `_${entry.suffix}` : ''}_${snapshot.sha256.slice(0, 16)}`;
      const version = {
        id, label: entry.label, date: entry.date, filename: entry.filename,
        file: `snapshots/${id}.json`, sha256: snapshot.sha256,
        gitBlobSha: entry.blobSha, sourceCommit: commitSha,
        directiveCount: snapshot.directiveCount, bytes: snapshot.bytes.length,
      };
      versions.push(version);
      snapshots.set(id, snapshot.bytes);
    }
  }
  const source = { repo: options.repo, ref: options.ref, directory: options.directory, commitSha };
  if (options.mode === 'fixed') Object.assign(source, { mode: 'fixed', filename: options.filename });
  const catalogHash = catalogHashFor(source, versions);
  const manifest = { schemaVersion: 1, catalogHash, latestVersionId: versions[0].id, source, versions };
  const changed = previous?.catalogHash !== catalogHash;
  let complete = Boolean(previous);
  for (const version of versions) {
    if (!(await snapshotIsValid(join(options.outputDir, version.file), version.sha256))) complete = false;
  }
  if (!options.dryRun && (changed || !complete)) await publishSnapshots(options.outputDir, manifest, snapshots);
  return {
    changed, repaired: !options.dryRun && !changed && !complete, repairNeeded: !complete,
    dryRun: Boolean(options.dryRun), outputDir: options.outputDir,
    manifest: !changed && complete ? previous : manifest,
    checkedSourceCommit: commitSha,
  };
}

export async function syncLedgers(input = {}) {
  const options = validateOptions({ ...getSyncOptionsFromEnv(), ...input });
  if (options.mode === 'fixed' && process.env.GITHUB_ACTIONS === 'true') {
    throw new Error('Fixed-source sync requires persistent local history and is not enabled in GitHub Actions. Run it from the same persistent local data directory; do not use a fresh runner.');
  }
  if (options.dryRun) return syncWithOptions(options);
  // Keep the lock next to the data directory, so invalid first-time downloads
  // cannot leave a live catalog behind. A second writer fails instead of racing
  // for the same sequence or dropping the first writer's immutable history.
  const lock = join(dirname(options.outputDir), `.${basename(options.outputDir)}-sync.lock`);
  await mkdir(dirname(lock), { recursive: true });
  try { await mkdir(lock); }
  catch (error) {
    if (error.code === 'EEXIST') {
      throw new Error(`Ledger sync is already running or its lock remains: ${lock}. Remove a stale lock only after confirming no sync process is running.`);
    }
    throw error;
  }
  try {
    await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
    return await syncWithOptions(options);
  } finally { await rm(lock, { recursive: true, force: true }); }
}

const V2_MAX_BYTES = 16 * 1024 * 1024;
const gitShaValid = value => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value || '');

/** Local persistent adapter for the v2 LedgerVersionStore contract. */
export function createLocalLedgerVersionStore(root) {
  const base = resolve(root);
  const pathFor = key => {
    if (typeof key !== 'string' || !/^snapshots\/[A-Za-z0-9._-]+\/lv2_[a-f0-9]{12}_[0-9]{8}_[a-f0-9]{16}\.json$/.test(key)) throw new Error('Unsafe snapshot key.');
    const target = resolve(base, key);
    if (!target.startsWith(`${base}/`)) throw new Error('Snapshot key escapes storage root.');
    return target;
  };
  const sourcePathFor = blobSha => {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(blobSha || '')) throw new Error('Unsafe source blob SHA.');
    return join(base, 'source-snapshots', `${blobSha}.json`);
  };
  const verifyGitBlob = (blobSha, bytes) => createHash(blobSha.length === 40 ? 'sha1' : 'sha256')
    .update(`blob ${bytes.length}\0`).update(bytes).digest('hex') === blobSha;
  async function compareAndSwapManifestUnlocked(expectedHash, nextManifest) {
    const path = join(base, 'index.json');
    let existing;
    try { existing = await readFile(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if ((existing ? sha256(existing) : null) !== expectedHash) return false;
    await mkdir(base, { recursive: true });
    const temp = join(base, `.manifest-${randomUUID()}.tmp`);
    let handle;
    try {
      handle = await open(temp, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify(nextManifest, null, 2)}\n`);
      await handle.sync(); await handle.close(); handle = null;
      await rename(temp, path);
      const directory = await open(base, 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    } finally { if (handle) await handle.close().catch(() => {}); await rm(temp, { force: true }); }
    return true;
  }
  async function withManifestLock(fn) {
    await mkdir(base, { recursive: true });
    const lock = join(base, '.manifest.lock');
    const started = Date.now();
    while (true) {
      try { await mkdir(lock, { mode: 0o700 }); break; }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (Date.now() - started > 30_000) throw new Error('Ledger manifest lock is busy or stale; refusing publication.');
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    try {
      await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
      const lockedStore = {
        readManifest: async () => {
          try { return JSON.parse(await readFile(join(base, 'index.json'), 'utf8')); }
          catch (error) { if (error.code === 'ENOENT') return null; throw error; }
        },
        manifestHash: async () => {
          try { return sha256(await readFile(join(base, 'index.json'))); }
          catch (error) { if (error.code === 'ENOENT') return null; throw error; }
        },
        readSnapshot: key => readFile(pathFor(key)),
        compareAndSwapManifest: compareAndSwapManifestUnlocked,
      };
      return await fn(lockedStore);
    } finally { await rm(lock, { recursive: true, force: true }); }
  }
  return {
    async readManifest() {
      try { return JSON.parse(await readFile(join(base, 'index.json'), 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
    async manifestHash() {
      try { return sha256(await readFile(join(base, 'index.json'))); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
    async putSnapshotImmutable(key, bytes, expectedSha256) {
      if (sha256(bytes) !== expectedSha256) throw new Error('Snapshot bytes do not match expected SHA-256.');
      const target = pathFor(key);
      await mkdir(dirname(target), { recursive: true });
      const staging = join(dirname(target), `.snapshot-${randomUUID()}.tmp`);
      let handle;
      try {
        handle = await open(staging, 'wx', 0o600);
        await handle.writeFile(bytes);
        await handle.sync();
        await handle.close(); handle = null;
        try { await link(staging, target); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        const published = await readFile(target);
        if (sha256(published) !== expectedSha256) throw new Error('Existing immutable snapshot hash mismatch.');
        const directory = await open(dirname(target), 'r');
        try { await directory.sync(); } finally { await directory.close(); }
      } catch (error) {
        if (handle) await handle.close().catch(() => {});
        throw error;
      } finally { await rm(staging, { force: true }); }
    },
    async putSourceSnapshotImmutable(blobSha, bytes) {
      if (!verifyGitBlob(blobSha, bytes)) throw new Error('Raw source archive does not match its Git blob SHA.');
      const target = sourcePathFor(blobSha);
      await mkdir(dirname(target), { recursive: true });
      const staging = join(dirname(target), `.source-${randomUUID()}.tmp`);
      let handle;
      try {
        handle = await open(staging, 'wx', 0o600);
        await handle.writeFile(bytes); await handle.sync(); await handle.close(); handle = null;
        try { await link(staging, target); } catch (error) { if (error.code !== 'EEXIST') throw error; }
        const published = await readFile(target);
        if (!verifyGitBlob(blobSha, published)) throw new Error('Existing raw source archive does not match its Git blob SHA.');
        const directory = await open(dirname(target), 'r');
        try { await directory.sync(); } finally { await directory.close(); }
      } catch (error) {
        if (handle) await handle.close().catch(() => {});
        throw error;
      } finally { await rm(staging, { force: true }); }
    },
    readSnapshot(key) { return readFile(pathFor(key)); },
    async compareAndSwapManifest(expectedHash, nextManifest) {
      return withManifestLock(locked => locked.compareAndSwapManifest(expectedHash, nextManifest));
    },
    withManifestLock,
    async withProjectLock(projectId, fn) {
      const locks = join(base, '.locks');
      await mkdir(locks, { recursive: true });
      const lock = join(locks, `${sha256(projectId)}.lock`);
      try { await mkdir(lock, { mode: 0o700 }); }
      catch (error) { if (error.code === 'EEXIST') throw new Error('Ledger project lock is busy; refusing concurrent sequence allocation.'); throw error; }
      try {
        await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
        return await fn();
      } finally { await rm(lock, { recursive: true, force: true }); }
    },
  };
}

function normalizeApprovedMappings(raw) {
  const sourceProjectIdField = raw?.sourceProjectIdField;
  const pairs = raw?.mappings;
  if (!raw || Object.keys(raw).some(key => !['sourceProjectIdField', 'mappings', 'allowSharedTarget'].includes(key))) throw new Error('Unsupported project mapping configuration; refusing v2 publication.');
  if (sourceProjectIdField !== 'project_id') throw new Error('Fixed source project ID field must be project_id; refusing v2 publication.');
  if (!Array.isArray(pairs) || pairs.length === 0) throw new Error('Approved project mapping is required; refusing v2 publication.');
  const sourceIds = new Set(), internalIds = new Set(), map = new Map();
  const validSourceId = value => typeof value === 'string' && /^(?:[A-Za-z0-9._-]{1,120}|\*)$/.test(value);
  for (const pair of pairs) {
    if (!pair || !validSourceId(pair.sourceProjectId) || !/^[A-Za-z0-9._-]{1,120}$/.test(pair.internalProjectId || '') || sourceIds.has(pair.sourceProjectId) || (raw.allowSharedTarget !== true && internalIds.has(pair.internalProjectId))) {
      throw new Error('Missing, invalid, duplicate, or ambiguous project mapping; refusing v2 publication.');
    }
    sourceIds.add(pair.sourceProjectId); internalIds.add(pair.internalProjectId); map.set(pair.sourceProjectId, pair.internalProjectId);
  }
  return { map, sourceProjectIdField, allowSharedTarget: raw.allowSharedTarget === true, revision: sha256(canonicalJson({ sourceProjectIdField, mappings: pairs.map(pair => ({ sourceProjectId: pair.sourceProjectId, internalProjectId: pair.internalProjectId })).sort((a, b) => a.sourceProjectId.localeCompare(b.sourceProjectId)) })) };
}

async function validateStoredManifest(store, manifest) {
  if (!manifest) return null;
  const snapshots = new Map();
  for (const project of manifest.projects || []) for (const version of project.versions || []) snapshots.set(version.snapshotKey, await store.readSnapshot(version.snapshotKey));
  return validateManifestV2(manifest, { readSnapshot: key => snapshots.get(key) });
}

/** Syncs the one frozen upstream file. Network is injectable; runtime mappings are never inferred. */
export async function syncLedgerV2(input = {}) {
  const ref = input.ref || 'main';
  if (ref !== 'main') throw new Error('v2 source ref is fixed to main.');
  const { map, sourceProjectIdField, revision, allowSharedTarget } = normalizeApprovedMappings(typeof input.mappingProvider === 'function' ? await input.mappingProvider() : input.mappings);
  if (typeof input.token !== 'string' || !input.token || /[\r\n]/.test(input.token)) throw new Error('A source read token must be injected by the caller.');
  const outputDir = resolve(input.outputDir || join(projectRoot, 'resources/ledgers/v2'));
  const store = input.store || createLocalLedgerVersionStore(outputDir);
  const options = { repo: 'abist-co-ltd/catia-agent-pipeline', ref, directory: 'resources', mode: 'fixed', filename: 'expert_directives.json', token: input.token, fetchImpl: input.fetchImpl || globalThis.fetch, maxBytes: V2_MAX_BYTES };
  const readGithub = createGithubReader(options);
  const { commitSha, files, repositoryPath } = await collectSourceFiles(readGithub, options);
  if (files.length !== 1 || files[0].filename !== LEDGER_V2_SOURCE.path.split('/').at(-1)) throw new Error('Fixed v2 source file is missing or ambiguous.');
  const entry = files[0], blob = await readGithub(`${repositoryPath}/git/blobs/${entry.blobSha}`);
  if (blob.encoding !== 'base64' || typeof blob.content !== 'string' || blob.sha !== entry.blobSha) throw new Error('Invalid fixed source blob response.');
  const encoded = blob.content.replace(/[\r\n]/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4) throw new Error('Invalid source base64.');
  const rawBytes = Buffer.from(encoded, 'base64');
  if (rawBytes.length !== entry.size || rawBytes.length !== blob.size || rawBytes.length > V2_MAX_BYTES) throw new Error('Source byte count mismatch or capacity exceeded.');
  const computedBlob = createHash(entry.blobSha.length === 40 ? 'sha1' : 'sha256').update(`blob ${rawBytes.length}\0`).update(rawBytes).digest('hex');
  if (computedBlob !== entry.blobSha) throw new Error('Source blob hash mismatch.');
  const rawText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(rawBytes);
  const parseStarted = performance.now();
  let rawLedger;
  try { rawLedger = JSON.parse(rawText.replace(/^\uFEFF/, '')); } catch { throw new Error('Fixed source is invalid JSON.'); }
  validateFixedSourceEnvelope(rawLedger);
  // Top-level metadata is deliberately not copied: ownership is not established by this contract.
  const partitions = projectDirectivesFromSource(rawLedger, map, sourceProjectIdField, { allowSharedTarget }).map(({ projectId, ledger }) => {
    const data = Buffer.from(JSON.stringify(ledger));
    const parsed = ledger;
    return { projectId, data, parsed, contentHash: contentSha256(parsed), snapshotHash: sha256(data), projectKey: sha256(projectId).slice(0, 12) };
  });
  const parseMs = +(performance.now() - parseStarted).toFixed(3);
  const fetchedAt = new Date().toISOString();
  const withProjectLocks = (ids, fn, index = 0) => index >= ids.length
    ? fn()
    : store.withProjectLock(ids[index], () => withProjectLocks(ids, fn, index + 1));
  return withProjectLocks(partitions.map(partition => partition.projectId).sort(), async () => {
    const publish = store.withManifestLock || (fn => fn(store));
    return publish(async manifestStore => {
    const previous = await manifestStore.readManifest();
    if (!previous && !input.store) {
      let artifacts = [];
      try { artifacts = await readdir(join(outputDir, 'snapshots')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (artifacts.length) throw new Error('v2 snapshots exist without an active manifest; restore history before syncing.');
    }
    await validateStoredManifest(manifestStore, previous);
    if (previous && (previous.source.repository !== LEDGER_V2_SOURCE.repository || previous.source.path !== LEDGER_V2_SOURCE.path || previous.source.ref !== ref)) throw new Error('Existing v2 history belongs to a different fixed source.');
    if (typeof store.putSourceSnapshotImmutable !== 'function') throw new Error('Storage adapter does not support immutable raw source archives.');
    await store.putSourceSnapshotImmutable(entry.blobSha, rawBytes);
    const nextProjects = previous ? [...previous.projects] : [];
    const pendingVersions = [];
    let changed = false;
    for (const partition of partitions) {
      const { projectId, data, parsed, contentHash, snapshotHash, projectKey } = partition;
      const projectIndex = nextProjects.findIndex(project => project.projectId === projectId);
      const priorProject = projectIndex >= 0 ? nextProjects[projectIndex] : null;
      const latest = priorProject?.versions[0];
      if (latest?.contentSha256 === contentHash) continue;
      changed = true;
      const sequence = (latest?.sequence || 0) + 1;
      if (sequence > 99999999 || (priorProject?.versions.length || 0) >= 10000) throw new Error('Ledger project version capacity exceeded.');
      const id = versionIdFor(projectId, sequence, contentHash), snapshotKey = `snapshots/${projectKey}/${id}.json`;
      const version = { id, sequence, capturedAt: new Date(input.now ? input.now() : Date.now()).toISOString(), sourceCommit: commitSha, sourceBlobSha: entry.blobSha, contentSha256: contentHash, sha256: snapshotHash, directiveCount: parsed.directives.length, bytes: data.length, snapshotKey };
      pendingVersions.push({ snapshotKey, data, snapshotHash });
      const nextProject = priorProject
        ? { ...priorProject, mappingRevision: revision, latestVersionId: id, versions: [version, ...priorProject.versions] }
        : { projectId, mappingRevision: revision, latestVersionId: id, versions: [version] };
      if (projectIndex >= 0) nextProjects[projectIndex] = nextProject;
      else nextProjects.push(nextProject);
    }
    if (!changed) {
      const next = { ...previous, source: { ...previous.source, commitSha, blobSha: entry.blobSha, fetchedAt }, catalogHash: '' };
      next.catalogHash = catalogHashForV2(next);
      validateManifestV2(next);
      const manifestStarted = performance.now();
      if (!await manifestStore.compareAndSwapManifest(await manifestStore.manifestHash(), next)) throw new Error('Manifest compare-and-swap failed; latest was not changed.');
      const manifestMs = +(performance.now() - manifestStarted).toFixed(3);
      const versions = partitions.map(partition => next.projects.find(project => project.projectId === partition.projectId).versions[0]);
      return { changed: false, manifest: next, version: versions[0], versions, sourceCheck: { commitSha, blobSha: entry.blobSha, fetchedAt }, metrics: { sourceBytes: rawBytes.length, snapshotBytes: partitions.reduce((total, partition) => total + partition.data.length, 0), parseMs, persistSnapshotMs: 0, manifestMs } };
    }
    const next = { schemaVersion: 2, catalogHash: '', source: { repository: LEDGER_V2_SOURCE.repository, path: LEDGER_V2_SOURCE.path, ref, commitSha, blobSha: entry.blobSha, fetchedAt }, projects: nextProjects };
    next.catalogHash = catalogHashForV2(next);
    validateManifestV2(next);
    const persistStarted = performance.now();
    for (const pending of pendingVersions) await store.putSnapshotImmutable(pending.snapshotKey, pending.data, pending.snapshotHash);
    const persistSnapshotMs = +(performance.now() - persistStarted).toFixed(3);
    const manifestStarted = performance.now();
    if (!await manifestStore.compareAndSwapManifest(await manifestStore.manifestHash(), next)) throw new Error('Manifest compare-and-swap failed; latest was not changed.');
    const manifestMs = +(performance.now() - manifestStarted).toFixed(3);
    const versions = partitions.map(partition => next.projects.find(project => project.projectId === partition.projectId).versions[0]);
    return { changed: true, manifest: next, version: versions[0], versions, sourceCheck: { commitSha, blobSha: entry.blobSha, fetchedAt }, metrics: { sourceBytes: rawBytes.length, snapshotBytes: pendingVersions.reduce((total, pending) => total + pending.data.length, 0), contentBytes: partitions.reduce((total, partition) => total + Buffer.byteLength(canonicalJson(partition.parsed)), 0), parseMs, persistSnapshotMs, manifestMs } };
    });
  });
}

/** Explicit CLI adapter: mapping data is read only from the caller-selected config file. */
export async function runLedgerV2Cli({ mappingConfigPath, outputDir, token, fetchImpl, now } = {}) {
  if (typeof mappingConfigPath !== 'string' || !mappingConfigPath) throw new Error('v2 sync requires an explicit --mapping-config file.');
  let mappingConfig;
  try { mappingConfig = JSON.parse(await readFile(resolve(mappingConfigPath), 'utf8')); }
  catch { throw new Error('v2 mapping configuration could not be read as JSON.'); }
  return syncLedgerV2({ mappings: mappingConfig, outputDir, token, fetchImpl, now });
}

async function main() {
  const { values } = parseArgs({ options: {
    repo: { type: 'string' }, ref: { type: 'string' }, directory: { type: 'string' }, output: { type: 'string' },
    mode: { type: 'string' }, file: { type: 'string' }, 'mapping-config': { type: 'string' },
    'dry-run': { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log('Usage: node scripts/ledger-sync.mjs [--mode dated|fixed|v2] [--mapping-config approved-mapping.json] [--file expert_directives.json] [--repo owner/repo] [--ref main] [--directory resources] [--output resources/ledgers] [--dry-run]\nToken: LEDGER_SOURCE_TOKEN (read-only source repository token). v2 requires an explicit Supervisor-maintained mapping config, writes under resources/ledgers/v2 by default, and is fixed to the contract source/ref. No AWS or approval-state writes.');
    return;
  }
  const options = getSyncOptionsFromEnv();
  if (values.mode === 'v2') {
    if (values.repo || values.directory || values.file || (values.ref && values.ref !== 'main') || values['dry-run']) {
      throw new Error('v2 CLI source and execution mode are fixed; only output and mapping config may be selected.');
    }
    const outputDir = values.output ? resolve(values.output) : join(options.outputDir, 'v2');
    const result = await runLedgerV2Cli({ mappingConfigPath: values['mapping-config'], outputDir, token: options.token });
    console.log(JSON.stringify({ changed: result.changed, latestVersionId: result.version.id, commitSha: result.sourceCheck.commitSha, blobSha: result.sourceCheck.blobSha }, null, 2));
    return;
  }
  for (const key of ['repo', 'ref', 'directory', 'mode']) if (values[key]) options[key] = values[key];
  if (values.file) options.filename = values.file;
  if (values.output) options.outputDir = values.output;
  const result = await syncLedgers({ ...options, dryRun: values['dry-run'] });
  console.log(JSON.stringify({
    changed: result.changed, dryRun: result.dryRun, repaired: result.repaired,
    versions: result.manifest.versions.length, latestVersionId: result.manifest.latestVersionId,
    catalogHash: result.manifest.catalogHash, checkedSourceCommit: result.checkedSourceCommit,
  }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(`Ledger sync failed: ${error.message}`); process.exitCode = 1; });
}
