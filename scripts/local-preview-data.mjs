/** Prepare real local ledger data without touching the source or project state. */
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createLedgerCatalog } from '../server/ledger-catalog.js';
import { MAX_LEDGER_BYTES, parseLedger } from '../shared/directives.js';
import { demoUsers, emptyState, finalizeLedgerVersion } from '../shared/domain.js';
import { terms } from '../client/src/knowledgeGraphModel.js';
import { catalogHashFor } from './ledger-sync.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const canonicalJson = value => Array.isArray(value) ? `[${value.map(canonicalJson).join(',')}]`
    : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
        : JSON.stringify(value);

async function boundedRead(path, maximum) {
    const info = await stat(path);
    if (!info.isFile()) throw new Error(`台账来源必须是文件：${path}`);
    if (info.size > maximum) throw new Error(`台账文件超过大小上限 ${maximum} bytes：${path}`);
    const bytes = await readFile(path);
    if (bytes.length > maximum) throw new Error(`台账文件超过大小上限 ${maximum} bytes：${path}`);
    return bytes;
}

function decodeLedger(bytes, path) {
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw new Error(`台账文件必须是 UTF-8：${path}`); }
    return parseLedger(text);
}

async function chooseSource(root, { ledgerPath, catalogDir }) {
    if (ledgerPath !== undefined && catalogDir !== undefined) throw new Error('--ledger 和 --catalog 只能选择一个。');
    for (const value of [ledgerPath, catalogDir]) {
        if (value !== undefined && (typeof value !== 'string' || !value.trim())) throw new Error('台账来源路径不能为空。');
    }
    if (ledgerPath !== undefined) return { type: 'file', path: resolve(root, ledgerPath) };
    if (catalogDir !== undefined) return { type: 'catalog', path: resolve(root, catalogDir) };

    const synchronized = resolve(root, 'resources/ledgers');
    try {
        // A present but unreadable/invalid index must not silently fall back to an
        // older bundled file. lstat also catches a broken index symlink.
        await lstat(join(synchronized, 'index.json'));
        return { type: 'catalog', path: synchronized };
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    let orphaned = [];
    try { orphaned = await readdir(join(synchronized, 'snapshots')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (orphaned.length) throw new Error('已同步的台账快照缺少 index.json，请先恢复版本目录，或用 --ledger 显式指定文件。');
    return { type: 'file', path: resolve(root, 'docs/expert_directives.json') };
}

async function copyCatalog(sourceDir, destination) {
    const indexPath = join(sourceDir, 'index.json');
    const indexBytes = await boundedRead(indexPath, 4 * 1024 * 1024);
    const reader = createLedgerCatalog(sourceDir);
    const listed = await reader.list();
    if (!listed.ready || !listed.versions.length) throw new Error(`台账版本目录为空：${sourceDir}`);
    if (!indexBytes.equals(await boundedRead(indexPath, 4 * 1024 * 1024))) {
        throw new Error('台账版本目录在读取过程中发生变化，请重新启动预览。');
    }
    // The reader has validated this exact index, including every snapshot path.
    const manifest = JSON.parse(indexBytes.toString('utf8'));
    for (const version of manifest.versions) {
        // Validate ALL history, not just the currently selected/latest version.
        const validated = await reader.get(version.id);
        const sourcePath = join(sourceDir, version.file);
        const bytes = await boundedRead(sourcePath, MAX_LEDGER_BYTES);
        const ledger = decodeLedger(bytes, sourcePath);
        if (bytes.length !== version.bytes || hash(bytes) !== version.sha256
            || validated.version.sha256 !== version.sha256
            || ledger.directives.length !== version.directiveCount) {
            throw new Error(`台账快照在复制时校验失败：${version.filename}`);
        }
        await writeFile(join(destination, version.file), bytes, { flag: 'wx', mode: 0o600 });
    }
    if (!indexBytes.equals(await boundedRead(indexPath, 4 * 1024 * 1024))) {
        throw new Error('台账版本目录在读取过程中发生变化，请重新启动预览。');
    }
    await writeFile(join(destination, 'index.json'), indexBytes, { flag: 'wx', mode: 0o600 });
}

async function copySingleLedger(sourcePath, destination, now) {
    const bytes = await boundedRead(sourcePath, MAX_LEDGER_BYTES);
    const ledger = decodeLedger(bytes, sourcePath);
    const capturedAt = new Date(now ? now() : Date.now()).toISOString();
    const japanTime = new Date(new Date(capturedAt).getTime() + 9 * 60 * 60 * 1000).toISOString();
    const date = japanTime.slice(0, 10);
    const filename = basename(sourcePath);
    if (filename.length > 255 || /[/\\]/.test(filename)) throw new Error('台账文件名过长或包含不支持的分隔符。');
    const sha256 = hash(bytes);
    const id = `local_${date}_${sha256.slice(0, 24)}`;
    const version = {
        id, label: `${filename.slice(0, 230)}（ローカルファイル）`, date, filename,
        file: `snapshots/${id}.json`, sha256,
        gitBlobSha: createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'),
        // This local file has no verified upstream commit. The zeros are the
        // schema's placeholder, explicitly paired with source.repo=local-file.
        sourceCommit: '0'.repeat(40), directiveCount: ledger.directives.length, bytes: bytes.length
    };
    if (/^[A-Za-z0-9_.-]+\.json$/.test(filename)) {
        Object.assign(version, {
            dateKind: 'captured', capturedAt, sequence: 1, sourceFilename: filename,
            contentSha256: hash(canonicalJson(ledger))
        });
    }
    const source = { repo: 'local-file', ref: 'local', directory: '.', commitSha: '0'.repeat(40) };
    const versions = [version];
    const manifest = { schemaVersion: 1, catalogHash: catalogHashFor(source, versions), latestVersionId: id, source, versions };
    await writeFile(join(destination, version.file), bytes, { flag: 'wx', mode: 0o600 });
    await writeFile(join(destination, 'index.json'), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
}

/**
 * The only writes occur in a new private temporary directory. The copied latest
 * ledger becomes an isolated editing/approval working copy for local preview;
 * it does not finalize or alter an existing project or invent approved history.
 */
export async function prepareLocalLedgerData(root, { ledgerPath, catalogDir, now } = {}) {
    const source = await chooseSource(resolve(root), { ledgerPath, catalogDir });
    const directory = await mkdtemp(join(tmpdir(), 'abkp-real-local-preview-'));
    const previewCatalogDir = join(directory, 'catalog');
    try {
        await mkdir(join(previewCatalogDir, 'snapshots'), { recursive: true, mode: 0o700 });
        if (source.type === 'catalog') await copyCatalog(source.path, previewCatalogDir);
        else await copySingleLedger(source.path, previewCatalogDir, now);

        const reader = createLedgerCatalog(previewCatalogDir);
        const listed = await reader.list();
        const latest = await reader.get(listed.latestVersionId);
        const state = emptyState();
        finalizeLedgerVersion(state, demoUsers[0], demoUsers, { ...latest, consent: true });
        await writeFile(join(directory, 'state.json'), JSON.stringify({ revision: 0, payload: state }), { flag: 'wx', mode: 0o600 });
        return {
            directory, catalogDir: previewCatalogDir, sourceLabel: source.path,
            directiveCount: latest.ledger.directives.length, versionCount: listed.versions.length,
            keywordCount: new Set(latest.ledger.directives.flatMap(directive => terms({ directive }))).size
        };
    } catch (error) {
        await rm(directory, { recursive: true, force: true });
        throw error;
    }
}
