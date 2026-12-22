import { createHash, randomUUID } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { MAX_LEDGER_BYTES, MAX_LEDGER_V2_BYTES, parseLedger, parseLedgerV2 } from '../shared/directives.js';
import { apply, canApprove, demoUsers, saveLedgerWorkspaceCorrection } from '../shared/domain.js';

const safeId = z.string().min(1).max(200).regex(/^[A-Za-z0-9._-]+$/);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const versionSchema = z.object({
    id: safeId,
    label: z.string().min(1).max(255),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    filename: z.string().min(1).max(255),
    file: z.string().max(230),
    sha256,
    gitBlobSha: z.string().regex(/^[a-f0-9]{40,64}$/),
    sourceCommit: z.string().regex(/^[a-f0-9]{40,64}$/),
    directiveCount: z.number().int().min(1).max(500),
    bytes: z.number().int().positive().max(MAX_LEDGER_BYTES),
    dateKind: z.literal('captured').optional(),
    capturedAt: z.string().datetime({ offset: true }).optional(),
    sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    sourceFilename: z.string().min(1).max(255).regex(/^[A-Za-z0-9_.-]+\.json$/).optional(),
    contentSha256: sha256.optional()
}).superRefine((version, context) => {
    const fields = ['capturedAt', 'sequence', 'sourceFilename', 'contentSha256'];
    if (version.dateKind === 'captured') {
        for (const field of fields) {
            if (version[field] === undefined) context.addIssue({ code: 'custom', path: [field], message: 'Captured versions require complete capture metadata' });
        }
        if (version.capturedAt) {
            const instant = new Date(version.capturedAt).getTime();
            // The displayed date belongs to Japan time, independent of server timezone.
            if (!Number.isFinite(instant) || new Date(instant + 9 * 60 * 60 * 1000).toISOString().slice(0, 10) !== version.date) {
                context.addIssue({ code: 'custom', path: ['date'], message: 'Captured date must match the Japan-time capture timestamp' });
            }
        }
    } else if (fields.some(field => version[field] !== undefined)) {
        context.addIssue({ code: 'custom', path: ['dateKind'], message: 'Capture metadata requires dateKind: captured' });
    }
});
const manifestSchema = z.object({
    schemaVersion: z.literal(1),
    catalogHash: sha256,
    latestVersionId: safeId,
    source: z.object({ repo: z.string(), ref: z.string(), directory: z.string(), commitSha: z.string() }),
    versions: z.array(versionSchema).min(1).max(10000)
});
const fail = (message, status) => { throw Object.assign(new Error(message), { status }); };

// A deployment has one source catalog. Bind it to its intended project rather
// than exposing company ledger files to every authenticated project member.
export function assertLedgerProject(project, { demo = false, projectId = process.env.LEDGER_PROJECT_ID } = {}) {
    if (!projectId && !demo) fail('定期台帳のプロジェクト設定が完了していません。管理者に確認してください。', 503);
    if (projectId && project !== projectId) fail('このプロジェクトでは定期台帳を利用できません。', 403);
}

export function createLedgerCatalog(directory = resolve(process.env.LEDGER_CATALOG_DIR || 'resources/ledgers')) {
    const root = resolve(directory);
    async function manifest() {
        let json;
        try {
            const filename = resolve(root, 'index.json');
            if ((await stat(filename)).size > 4 * 1024 * 1024) throw new Error('Ledger catalog is too large');
            json = await readFile(filename, 'utf8');
        } catch (error) {
            if (error.code === 'ENOENT') return null;
            throw error;
        }
        const parsed = manifestSchema.safeParse(JSON.parse(json));
        if (!parsed.success) throw new Error('Ledger catalog metadata is invalid');
        const data = parsed.data;
        const ids = new Set();
        for (const version of data.versions) {
            if (ids.has(version.id) || version.file !== `snapshots/${version.id}.json` || /[/\\]/.test(version.filename)) throw new Error('Ledger catalog paths or identifiers are invalid');
            ids.add(version.id);
        }
        if (!ids.has(data.latestVersionId)) throw new Error('Ledger catalog latest version is missing');
        return data;
    }
    const publicVersion = ({ id, label, date, filename, sha256, directiveCount, dateKind, capturedAt, sequence, sourceFilename, contentSha256 }) => ({
        id, label, date, filename, sha256, directiveCount,
        ...(dateKind === 'captured' ? { dateKind, capturedAt, sequence, sourceFilename, contentSha256 } : {})
    });
    return {
        async list() {
            const data = await manifest();
            if (!data) return { ready: false, latestVersionId: null, versions: [] };
            return { ready: true, latestVersionId: data.latestVersionId, versions: data.versions.map(publicVersion) };
        },
        async get(id) {
            if (!safeId.safeParse(id).success) fail('台帳の版が見つかりません。', 404);
            const data = await manifest();
            const version = data?.versions.find(item => item.id === id);
            if (!version) fail('台帳の版が見つかりません。', 404);
            const [rootPath, filePath] = await Promise.all([realpath(root), realpath(resolve(root, version.file))]);
            if (!filePath.startsWith(rootPath + sep)) throw new Error('Ledger snapshot is outside the catalog');
            if ((await stat(filePath)).size > MAX_LEDGER_BYTES) throw new Error('Ledger snapshot is too large');
            const bytes = await readFile(filePath);
            if (bytes.length !== version.bytes || createHash('sha256').update(bytes).digest('hex') !== version.sha256) throw new Error('Ledger snapshot integrity check failed');
            const ledger = parseLedger(bytes.toString('utf8'));
            if (ledger.directives.length !== version.directiveCount) throw new Error('Ledger snapshot record count is invalid');
            return { version: publicVersion(version), ledger };
        }
    };
}

const v2VersionId = /^lv2_[a-f0-9]{12}_[0-9]{8}_[a-f0-9]{16}$/;
const v2Sha = z.string().regex(/^[a-f0-9]{64}$/);
const v2GitSha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const v2SafeId = z.string().min(1).max(120).regex(/^[A-Za-z0-9._-]+$/);
const v2VersionSchema = z.object({
    id: z.string().regex(v2VersionId), sequence: z.number().int().min(1).max(99999999),
    capturedAt: z.string().datetime({ offset: true }), sourceCommit: v2GitSha.optional(), sourceBlobSha: v2GitSha.optional(), captureKind: z.enum(['upstream', 'historical-local-archive']).optional(),
    contentSha256: v2Sha, sha256: v2Sha, directiveCount: z.number().int().min(1).max(10000),
    bytes: z.number().int().min(1).max(MAX_LEDGER_V2_BYTES),
    snapshotKey: z.string().regex(/^snapshots\/[A-Za-z0-9._-]+\/lv2_[a-f0-9]{12}_[0-9]{8}_[a-f0-9]{16}\.json$/)
}).strict().superRefine((version, context) => {
    const historical = version.captureKind === 'historical-local-archive';
    if (historical ? (version.sourceCommit !== undefined || version.sourceBlobSha !== undefined) : (!version.sourceCommit || !version.sourceBlobSha || (version.captureKind !== undefined && version.captureKind !== 'upstream'))) context.addIssue({ code: 'custom', message: 'version provenance is invalid' });
});
const v2ProjectSchema = z.object({
    projectId: v2SafeId, mappingRevision: v2Sha, latestVersionId: z.string().regex(v2VersionId),
    versions: z.array(v2VersionSchema).min(1).max(10000)
}).strict();
const v2ManifestSchema = z.object({
    schemaVersion: z.literal(2), catalogHash: v2Sha,
    source: z.object({ repository: z.literal('abist-co-ltd/catia-agent-pipeline'), path: z.literal('resources/expert_directives.json'), ref: z.string().min(1).max(255), commitSha: v2GitSha, blobSha: v2GitSha, fetchedAt: z.string().datetime({ offset: true }) }).strict(),
    projects: z.array(v2ProjectSchema).min(1)
}).strict();
const canonicalJson = value => Array.isArray(value) ? `[${value.map(canonicalJson).join(',')}]`
    : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
        : JSON.stringify(value);
const digest = value => createHash('sha256').update(value).digest('hex');
const safeLocalId = value => typeof value === 'string' && /^[A-Za-z0-9._-]{1,120}$/.test(value);
const safeSourceMappingId = value => typeof value === 'string' && /^(?:[A-Za-z0-9._-]{1,120}|\*)$/.test(value);

function normalizeLedgerProjectMap(sourceToInternalProject) {
    if (!Array.isArray(sourceToInternalProject) || !sourceToInternalProject.length) throw new Error('An explicit source-to-internal project mapping is required');
    if (sourceToInternalProject.some(item => !item || typeof item !== 'object' || Array.isArray(item)
        || Object.keys(item).length !== 2 || !Object.hasOwn(item, 'sourceProjectId') || !Object.hasOwn(item, 'internalProjectId'))) throw new Error('The local v2 project mapping is invalid');
    const entries = sourceToInternalProject.map(item => [item?.sourceProjectId, item?.internalProjectId]);
    if (entries.some(([source, target]) => !safeSourceMappingId(source) || !safeLocalId(target))) throw new Error('The local v2 project mapping is invalid');
    if (new Set(entries.map(([source]) => source)).size !== entries.length) throw new Error('The local v2 project mapping has duplicate source IDs');
    const targets = new Map();
    for (const [source, target] of entries) targets.set(target, [...(targets.get(target) || []), source]);
    return new Map([...targets].map(([target, sources]) => [target, new Set(sources)]));
}

/** Read-only filesystem provider for an explicitly mapped local v2 catalog. */
export function createLocalLedgerV2Provider({ directory, sourceToInternalProject }) {
    if (typeof directory !== 'string' || !directory.trim()) throw new Error('An explicit v2 data directory is required');
    const root = resolve(directory);
    const internalToSource = normalizeLedgerProjectMap(sourceToInternalProject);
    async function readManifest() {
        let bytes;
        try {
            const manifestPath = resolve(root, 'index.json');
            const rootPath = await realpath(root);
            const realManifest = await realpath(manifestPath);
            if (!realManifest.startsWith(rootPath + sep) || (await stat(realManifest)).size > 4 * 1024 * 1024) throw new Error('Local v2 manifest path or size is invalid');
            bytes = await readFile(realManifest);
        } catch (error) {
            if (error.code === 'ENOENT') return null;
            throw error;
        }
        let parsedJson;
        try { parsedJson = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes).replace(/^\uFEFF/, '')); }
        catch { throw new Error('Local v2 manifest is invalid'); }
        const parsed = v2ManifestSchema.safeParse(parsedJson);
        if (!parsed.success) throw new Error('Local v2 manifest is invalid');
        const manifest = parsed.data;
        const { catalogHash, ...withoutHash } = manifest;
        if (digest(canonicalJson(withoutHash)) !== catalogHash) throw new Error('Local v2 manifest hash is invalid');
        const projectIds = new Set(), versionIds = new Set();
        for (const project of manifest.projects) {
            if (projectIds.has(project.projectId) || !internalToSource.has(project.projectId)) throw new Error('Local v2 manifest project mapping is unknown or ambiguous');
            projectIds.add(project.projectId);
            if (project.latestVersionId !== project.versions[0].id) throw new Error('Local v2 latest version is invalid');
            const sequences = project.versions.map(version => version.sequence);
            if (sequences.at(-1) !== 1 || sequences.some((sequence, index) => index > 0 && sequence !== sequences[index - 1] - 1)) throw new Error('Local v2 version sequence is invalid');
            for (const version of project.versions) {
                const expectedId = `lv2_${digest(project.projectId).slice(0, 12)}_${String(version.sequence).padStart(8, '0')}_${version.contentSha256.slice(0, 16)}`;
                if (versionIds.has(version.id) || version.id !== expectedId || (version.captureKind === 'historical-local-archive' ? (version.sourceCommit !== undefined || version.sourceBlobSha !== undefined) : (version.sourceCommit !== manifest.source.commitSha || version.sourceBlobSha !== manifest.source.blobSha))
                    || version.snapshotKey !== `snapshots/${digest(project.projectId).slice(0, 12)}/${version.id}.json`) throw new Error('Local v2 version metadata is invalid');
                versionIds.add(version.id);
            }
        }
        return manifest;
    }
    async function loadVersion(projectId, versionId) {
        if (!internalToSource.has(projectId)) return null;
        const manifest = await readManifest();
        const project = manifest?.projects.find(item => item.projectId === projectId);
        const version = project?.versions.find(item => item.id === versionId);
        if (!version) return null;
        const rootPath = await realpath(root);
        const filePath = resolve(root, version.snapshotKey);
        const realFile = await realpath(filePath);
        if (!realFile.startsWith(rootPath + sep) || (await stat(realFile)).size > MAX_LEDGER_V2_BYTES) throw new Error('Local v2 snapshot path or size is invalid');
        const bytes = await readFile(realFile);
        if (bytes.length !== version.bytes || digest(bytes) !== version.sha256) throw new Error('Local v2 snapshot integrity check failed');
        let text;
        try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
        catch { throw new Error('Local v2 snapshot is invalid'); }
        const ledger = parseLedgerV2(text);
        if (ledger.directives.length !== version.directiveCount || digest(canonicalJson(ledger)) !== version.contentSha256) throw new Error('Local v2 snapshot content is invalid');
        const recordHashes = Object.fromEntries(ledger.directives.map(record => [record.id, digest(canonicalJson(record))]));
        return { version: structuredClone(version), directives: ledger.directives, recordHashes };
    }
    return {
        async getProject(projectId) {
            if (!internalToSource.has(projectId)) return null;
            const project = (await readManifest())?.projects.find(item => item.projectId === projectId);
            return project ? { ...project, authorizedSourceProjectIds: [...internalToSource.get(projectId)], versions: structuredClone(project.versions) } : null;
        },
        async getVersion(projectId, versionId) {
            const loaded = await loadVersion(projectId, versionId);
            return loaded ? { version: loaded.version, directives: loaded.directives, recordHashes: loaded.recordHashes } : null;
        },
        async getDiff(projectId, fromVersionId, toVersionId) {
            const [from, to] = await Promise.all([loadVersion(projectId, fromVersionId), loadVersion(projectId, toVersionId)]);
            if (!from || !to) return null;
            const before = new Map(from.directives.map(record => [record.id, record]));
            const after = new Map(to.directives.map(record => [record.id, record]));
            const added = [], removed = [], modified = [], unchanged = [];
            for (const id of [...new Set([...before.keys(), ...after.keys()])].sort()) {
                if (!before.has(id)) { added.push(after.get(id)); continue; }
                if (!after.has(id)) { removed.push(before.get(id)); continue; }
                const a = before.get(id), b = after.get(id);
                if (isDeepStrictEqual(a, b)) { unchanged.push({ id, contentSha256: from.recordHashes[id] }); continue; }
                const change = { id };
                if (a.text !== b.text) change.text = { before: a.text, after: b.text };
                const attributes = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(key => key !== 'id' && key !== 'text').sort().flatMap(name => {
                    const left = Object.hasOwn(a, name), right = Object.hasOwn(b, name);
                    if (left === right && (!left || isDeepStrictEqual(a[name], b[name]))) return [];
                    return [{ name, before: left ? { present: true, value: a[name] } : { present: false }, after: right ? { present: true, value: b[name] } : { present: false } }];
                });
                if (attributes.length) change.attributes = attributes;
                modified.push(change);
            }
            return { schemaVersion: 2, fromVersionId, toVersionId, counts: { added: added.length, removed: removed.length, modified: modified.length, unchanged: unchanged.length }, added, removed, modified, unchanged };
        }
    };
}

const localPreviewVersionId = /^localpv_[a-f0-9]{64}$/;
const safeSourceProjectId = value => typeof value === 'string'
    && /^[\x21-\x7e]{1,200}$/.test(value);
const safeLocalPreviewDirectiveId = value => typeof value === 'string'
    && /^[A-Za-z0-9._-]{1,120}$/.test(value);
const localPreviewFilename = /^(?:expert_directives_historical\.json|expert_directives_\d{8}_\d{2}\.json)$/;
const MAX_LOCAL_PREVIEW_CATALOG_BYTES = 4 * 1024 * 1024;
const MAX_LOCAL_PREVIEW_SNAPSHOT_BYTES = 64 * 1024 * 1024;
const MAX_LOCAL_PREVIEW_DIRECTIVES = 100000;

function normalizeLocalPreviewMapping(mapping, internalProjectId) {
    if (!Array.isArray(mapping) || !mapping.length || !safeLocalId(internalProjectId)) throw new Error('An explicit local preview project mapping is required');
    if (mapping.some(item => !item || typeof item !== 'object' || Array.isArray(item)
        || Object.keys(item).length !== 2 || !Object.hasOwn(item, 'sourceProjectId') || !Object.hasOwn(item, 'internalProjectId')
        || !safeSourceProjectId(item.sourceProjectId) || item.internalProjectId !== internalProjectId)) throw new Error('The local preview project mapping is invalid');
    const sourceIds = mapping.map(item => item.sourceProjectId);
    if (new Set(sourceIds).size !== sourceIds.length) throw new Error('The local preview project mapping has duplicate source IDs');
    return new Set(sourceIds);
}

function parseLocalPreviewSnapshotBytes(bytes) {
    if (bytes.length > MAX_LOCAL_PREVIEW_SNAPSHOT_BYTES) throw new Error('Local preview snapshot exceeds its configured resource limit');
    let parsed;
    try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes).replace(/^\uFEFF/, '')); }
    catch { throw new Error('Local preview snapshot is invalid'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.directives)
        || parsed.directives.length < 1 || parsed.directives.length > MAX_LOCAL_PREVIEW_DIRECTIVES) throw new Error('Local preview snapshot record count is invalid');
    const ids = new Set();
    for (const record of parsed.directives) {
        if (!record || typeof record !== 'object' || Array.isArray(record) || typeof record.id !== 'string' || !record.id.trim()
            || typeof record.kind !== 'string' || !record.kind.trim() || typeof record.text !== 'string') throw new Error('Local preview snapshot has an invalid directive');
        if (ids.has(record.id)) throw new Error('Local preview snapshot has duplicate directive IDs');
        ids.add(record.id);
    }
    return parsed;
}

/** Read-only adapter for A's opt-in local preview catalog; its project map is local-only. */
export function createLocalLedgerPreviewProvider({ catalogPath, snapshotsDirectory, internalProjectId, sourceToInternalProject }) {
    if (typeof catalogPath !== 'string' || !catalogPath.trim() || typeof snapshotsDirectory !== 'string' || !snapshotsDirectory.trim()) throw new Error('Explicit local preview catalog and snapshot directories are required');
    const catalogFile = resolve(catalogPath), snapshotsRoot = resolve(snapshotsDirectory);
    const allowedSources = normalizeLocalPreviewMapping(sourceToInternalProject, internalProjectId);

    async function readCatalog() {
        let bytes;
        try {
            const realRoot = await realpath(catalogFile);
            if ((await stat(realRoot)).size > MAX_LOCAL_PREVIEW_CATALOG_BYTES) throw new Error('Local preview catalog exceeds its configured resource limit');
            bytes = await readFile(realRoot);
        } catch (error) {
            if (error.code === 'ENOENT') throw new Error('Local preview catalog is unavailable');
            throw error;
        }
        let catalog;
        try { catalog = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes).replace(/^\uFEFF/, '')); }
        catch { throw new Error('Local preview catalog is invalid'); }
        if (!catalog || catalog.schemaVersion !== 1 || catalog.format !== 'abkp-local-preview-catalog'
            || catalog.source?.repository !== 'abist-co-ltd/catia-agent-pipeline' || catalog.source?.path !== 'resources/expert_directives.json' || catalog.source?.ref !== 'main'
            || !Array.isArray(catalog.versions) || !catalog.versions.length
            || typeof catalog.catalogHash !== 'string' || !/^[a-f0-9]{64}$/.test(catalog.catalogHash)) throw new Error('Local preview catalog metadata is invalid');
        const { catalogHash, ...identity } = catalog;
        if (digest(canonicalJson(identity)) !== catalogHash) throw new Error('Local preview catalog integrity check failed');
        const ids = new Set();
        for (const version of catalog.versions) {
            if (!version || !localPreviewVersionId.test(version.versionId || '') || version.versionId !== `localpv_${version.contentSha256}` || ids.has(version.versionId)
                || !localPreviewFilename.test(version.filename || '') || !['historical', 'dated'].includes(version.captureKind)
                || version.captureKind === 'historical' && (version.filename !== 'expert_directives_historical.json' || version.capturedAt !== null || version.capturedDate !== null)
                || version.captureKind === 'dated' && (version.capturedAt !== null || !/^\d{4}-\d{2}-\d{2}$/.test(version.capturedDate || '') || version.filename.slice(18, 22) !== version.capturedDate.slice(0, 4))
                || !/^[a-f0-9]{64}$/.test(version.rawSha256 || '') || !/^[a-f0-9]{64}$/.test(version.contentSha256 || '')
                || !Number.isSafeInteger(version.recordCount) || version.recordCount < 1
                || !Array.isArray(version.sourceFiles) || !version.sourceFiles.length
                || !version.sourceFiles.some(file => file?.filename === version.filename && file.rawSha256 === version.rawSha256
                    && /^[a-f0-9]{40}$/.test(file.sourceBlobSha || ''))) throw new Error('Local preview catalog version metadata is invalid');
            if (ids.has(version.versionId)) throw new Error('Local preview catalog contains duplicate version identifiers');
            ids.add(version.versionId);
        }
        if (!ids.has(catalog.latestVersionId) || catalog.versions[0].captureKind !== 'historical') throw new Error('Local preview catalog latest or historical version is invalid');
        return catalog;
    }

    async function loadVersion(versionId) {
        if (!localPreviewVersionId.test(versionId || '')) return null;
        const catalog = await readCatalog();
        const version = catalog.versions.find(item => item.versionId === versionId);
        if (!version) return null;
        const filePath = resolve(snapshotsRoot, version.filename);
        if (!filePath.startsWith(`${snapshotsRoot}${sep}`) || (await stat(filePath)).size > MAX_LOCAL_PREVIEW_SNAPSHOT_BYTES) throw new Error('Local preview snapshot path or size is invalid');
        const realRoot = await realpath(snapshotsRoot), realFile = await realpath(filePath);
        if (!realFile.startsWith(`${realRoot}${sep}`)) throw new Error('Local preview snapshot path is invalid');
        const bytes = await readFile(realFile);
        if (digest(bytes) !== version.rawSha256) throw new Error('Local preview snapshot integrity check failed');
        const ledger = parseLocalPreviewSnapshotBytes(bytes);
        if (digest(canonicalJson(ledger)) !== version.contentSha256 || ledger.directives.length !== version.recordCount) throw new Error('Local preview snapshot content check failed');
        let sourceProjectCount = 0, unclassifiedRecordCount = 0;
        const seenSources = new Set();
        const directives = ledger.directives.map(record => {
            const rawProjectId = record.project_id;
            const sourceProjectId = typeof rawProjectId === 'string' && rawProjectId.trim() ? rawProjectId : null;
            if (sourceProjectId && !allowedSources.has(sourceProjectId)) throw new Error('Local preview snapshot contains an unmapped source project');
            if (!sourceProjectId) unclassifiedRecordCount++;
            else seenSources.add(sourceProjectId);
            return { ...record, sourceProjectId, sourceProjectAttribution: sourceProjectId ? 'source' : 'unclassified' };
        });
        sourceProjectCount = seenSources.size;
        if (sourceProjectCount !== version.sourceProjectCount || unclassifiedRecordCount !== version.unclassifiedRecordCount) throw new Error('Local preview snapshot classification counts are invalid');
        const label = version.captureKind === 'historical' ? `初期データ（${version.recordCount}件）` : `${version.capturedDate}（${version.recordCount}件）`;
        return {
            id: version.versionId, sequence: null, capturedAt: null, capturedDate: version.capturedDate,
            captureKind: version.captureKind, label, sourceCommit: version.source?.sourceCommit || null,
            sourceBlobSha: version.source?.sourceBlobSha || version.sourceFiles[0].sourceBlobSha,
            contentSha256: version.contentSha256, sha256: version.rawSha256,
            directiveCount: version.recordCount, bytes: bytes.length,
            sourceProjectIds: [...seenSources].sort(), unclassifiedCount: unclassifiedRecordCount,
            directives
        };
    }

    return {
        async getProject(projectId) {
            if (projectId !== internalProjectId) return null;
            const catalog = await readCatalog();
            return { projectId: internalProjectId, latestVersionId: catalog.latestVersionId, authorizedSourceProjectIds: [...allowedSources], versions: catalog.versions };
        },
        async getVersion(projectId, versionId) {
            if (projectId !== internalProjectId) return null;
            const version = await loadVersion(versionId);
            return version ? {
                version, directives: version.directives,
                recordHashes: Object.fromEntries(version.directives.map(record => [record.id, digest(canonicalJson(record))]))
            } : null;
        },
        async getDetail(projectId, versionId, options = {}) {
            if (projectId !== internalProjectId) return null;
            const version = await loadVersion(versionId);
            if (!version) return null;
            const { limit = 200, cursor, sourceProjectId, classification } = options;
            const pageLimit = Number(limit);
            if (!Number.isInteger(pageLimit) || pageLimit < 1 || pageLimit > 1000) fail('limit は1から1000で指定してください。', 400);
            if (sourceProjectId !== undefined && !allowedSources.has(sourceProjectId)) return null;
            if (classification !== undefined && classification !== 'unclassified' || sourceProjectId !== undefined && classification !== undefined) fail('分類フィルターが正しくありません。', 400);
            const filter = sourceProjectId !== undefined ? { sourceProjectId } : classification ? { classification } : {};
            let offset = 0;
            if (cursor) {
                try {
                    if (!/^[A-Za-z0-9_-]{1,256}$/.test(cursor)) throw new Error();
                    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
                    if (decoded.versionId !== versionId || decoded.sourceProjectId !== filter.sourceProjectId || decoded.classification !== filter.classification
                        || !Number.isSafeInteger(decoded.offset) || decoded.offset < 0) throw new Error();
                    offset = decoded.offset;
                } catch { fail('カーソルが正しくありません。', 400); }
            }
            const filtered = version.directives.filter(record => sourceProjectId !== undefined
                ? record.sourceProjectId === sourceProjectId : classification === 'unclassified' ? record.sourceProjectAttribution === 'unclassified' : true);
            const directives = filtered.slice(offset, offset + pageLimit), nextOffset = offset + directives.length;
            const { directives: ignored, ...publicVersion } = version;
            return { version: publicVersion, directives, nextCursor: nextOffset < filtered.length
                ? Buffer.from(JSON.stringify({ versionId, offset: nextOffset, ...filter })).toString('base64url') : null };
        }
    };
}

/** Narrow API for the local catalog's non-v2 identifiers; never used by production routes. */
export function createLocalLedgerPreviewApi({ provider, now = () => new Date().toISOString(), id = () => `local-workspace-${randomUUID()}` }) {
    return {
        async list(projectId, { limit = 50, cursor } = {}) {
            const pageLimit = Number(limit);
            if (!Number.isInteger(pageLimit) || pageLimit < 1 || pageLimit > 100) fail('limit は1から100で指定してください。', 400);
            const project = await provider.getProject(projectId);
            if (!project) return { schemaVersion: 1, ready: false, latestVersionId: null, authorizedSourceProjectIds: [], versions: [], nextCursor: null };
            let offset = 0;
            if (cursor) {
                try {
                    if (!/^[A-Za-z0-9_-]{1,256}$/.test(cursor)) throw new Error();
                    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
                    if (!Number.isSafeInteger(decoded.offset) || decoded.offset < 0) throw new Error();
                    offset = decoded.offset;
                } catch { fail('カーソルが正しくありません。', 400); }
            }
            const selected = project.versions.slice(offset, offset + pageLimit);
            const versions = [];
            for (const metadata of selected) {
                const loaded = await provider.getVersion(projectId, metadata.versionId);
                if (!loaded) throw new Error('Local preview snapshot is unavailable');
                const { id, sequence, capturedAt, capturedDate, captureKind, label, sourceCommit, sourceBlobSha, contentSha256, sha256, directiveCount, bytes, sourceProjectIds, unclassifiedCount } = loaded.version;
                versions.push({ id, sequence, capturedAt, capturedDate, captureKind, label, sourceCommit, sourceBlobSha, contentSha256, sha256, directiveCount, bytes, sourceProjectIds, unclassifiedCount });
            }
            const nextOffset = offset + selected.length;
            return {
                schemaVersion: 1, ready: true, latestVersionId: project.latestVersionId,
                authorizedSourceProjectIds: [...project.authorizedSourceProjectIds].sort(), versions,
                nextCursor: nextOffset < project.versions.length ? Buffer.from(JSON.stringify({ offset: nextOffset })).toString('base64url') : null
            };
        },
        async get(projectId, versionId, options = {}) {
            const detail = await provider.getDetail(projectId, versionId, options);
            if (!detail) fail('台帳の版が見つかりません。', 404);
            return detail;
        },
        async createWorkspace({ projectId, actor, state, sourceVersionId, sourceProjectId, directiveId, confirm, idempotencyKey }) {
            if (!localPreviewVersionId.test(sourceVersionId || '') || !/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey || '')) fail('入力形式が正しくありません。', 400);
            if (confirm !== true) fail('明示的な確認が必要です。', 400);
            if (!canApprove(actor?.role)) fail('この操作は許可されていません。', 403);
            if (!safeSourceProjectId(sourceProjectId) || !safeLocalPreviewDirectiveId(directiveId)) fail('修正対象が正しくありません。', 400);
            const source = await provider.getVersion(projectId, sourceVersionId);
            if (!source) fail('台帳の版が見つかりません。', 404);
            if (source.directives.some(directive => !/^[A-Za-z0-9._-]{1,120}$/.test(directive.id || '') || !/^[a-f0-9]{64}$/.test(source.recordHashes?.[directive.id] || ''))) fail('台帳版の検証が完了していません。', 503);
            const directive = source.directives.find(item => item.id === directiveId && item.sourceProjectId === sourceProjectId);
            if (!directive) fail('台帳の版が見つかりません。', 404);
            const workspaces = state.ledgerWorkspaces ??= [];
            const matchesScope = item => item.projectId === projectId && item.sourceProjectId === sourceProjectId
                && item.sourceVersionId === sourceVersionId && item.directiveId === directiveId;
            const keyMatch = workspaces.find(item => matchesScope(item) && item.idempotencyKey === idempotencyKey);
            if (keyMatch) {
                return { workspaceId: keyMatch.id, sourceVersionId, state: keyMatch.state, createdAt: keyMatch.createdAt, created: false };
            }
            const existing = workspaces.find(matchesScope);
            if (existing) return { workspaceId: existing.id, sourceVersionId, state: existing.state, createdAt: existing.createdAt, created: false };
            const createdAt = now();
            const workspace = {
                id: id(), projectId, sourceProjectId, sourceVersionId, ledgerVersionId: sourceVersionId, directiveId,
                sourceContentSha256: source.version.contentSha256,
                state: 'draft', createdAt, createdBy: actor.id, idempotencyKey,
                entries: [{ directiveId, sourceRecordSha256: source.recordHashes[directiveId], directive: structuredClone(directive), state: 'draft' }],
                events: [{ type: 'created-from-ledger-version', at: createdAt, actorId: actor.id, sourceProjectId, ledgerVersionId: sourceVersionId, directiveId }]
            };
            workspaces.push(workspace);
            return { workspaceId: workspace.id, sourceVersionId, state: workspace.state, createdAt, created: true };
        },
        async getWorkspace({ projectId, state, sourceVersionId, sourceProjectId, directiveId }) {
            if (!localPreviewVersionId.test(sourceVersionId || '') || !safeSourceProjectId(sourceProjectId)
                || !safeLocalPreviewDirectiveId(directiveId)) fail('修正対象が正しくありません。', 400);
            if (!await provider.getVersion(projectId, sourceVersionId)) fail('台帳の版が見つかりません。', 404);
            const workspace = (state.ledgerWorkspaces || []).find(item => item.projectId === projectId && item.sourceVersionId === sourceVersionId
                && item.sourceProjectId === sourceProjectId && item.directiveId === directiveId);
            return workspace ? structuredClone(workspace) : null;
        },
        async saveWorkspaceCorrection({ projectId, actor, users = demoUsers, state, workspaceId, directiveId, correction }) {
            const workspace = state.ledgerWorkspaces?.find(item => item.id === workspaceId && item.projectId === projectId);
            if (!workspace || workspace.directiveId !== directiveId) fail('作業コピーが見つかりません。', 404);
            if (workspace.createdBy !== actor?.id) fail('作業コピーの作成者のみ修正案を変更できます。', 403);
            const original = workspace.entries.find(item => item.directiveId === directiveId)?.directive;
            const saved = saveLedgerWorkspaceCorrection({ state, projectId, actor, workspaceId, directiveId, ...correction, now });
            const entry = workspace.entries.find(item => item.directiveId === directiveId);
            entry.originalDirective = structuredClone(original);
            entry.pendingCorrection.operatorId = actor.id;
            entry.pendingCorrection.originalDirective = structuredClone(original);

            // Create a normal approval card backed by a private working copy of this
            // record. The raw catalog snapshot is never used as writable state.
            if (!entry.approvalCardId) {
                const rawId = `RAW-${randomUUID()}`;
                const cardId = `LEDGER-${randomUUID()}`;
                const directive = structuredClone(original);
                const title = Array.from(directive.text.replace(/\s+/g, ' '));
                state.raw.unshift({ id: rawId, owner: actor.id, text: JSON.stringify(directive, null, 2), files: [], revision: 1, scope: 'project', createdAt: now(), source: {
                    provider: 'ledger-correction-workspace', internalProjectId: projectId, sourceProjectId: workspace.sourceProjectId,
                    ledgerVersionId: workspace.sourceVersionId, directiveId, workspaceId: workspace.id, sourceRecordSha256: entry.sourceRecordSha256
                } });
                state.cards.unshift({ id: cardId, rawId, rawRevision: 1, owner: actor.id, version: 1, versions: [], directive,
                    title: title.slice(0, 90).join('') + (title.length > 90 ? '…' : ''), problem: directive.scope, conditions: directive.scope,
                    action: directive.text, evidence: directive.source, claim: 'unverified', resolved: true, simulation: false,
                    status: 'draft', route: [], step: 0, votes: [], importance: '重要', priority: 'P2', category: '副知識',
                    createdAt: now(), ledgerVersionId: workspace.sourceVersionId, sourceProjectId: workspace.sourceProjectId, workspaceId: workspace.id
                });
                entry.approvalCardId = cardId;
            }
            const card = state.cards.find(item => item.id === entry.approvalCardId);
            if (!card) fail('承認用の作業カードが見つかりません。', 409);
            apply(state, actor, users, 'correct', { id: card.id, version: card.version, text: correction.text, scope: correction.scope, keywords: correction.keywords, reason: correction.reason });
            return { ...saved, cardId: entry.approvalCardId };
        }
    };
}

const cursorEncode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
function cursorDecode(value, versionId, filter = {}) {
    if (!value) return 0;
    try {
        if (!/^[A-Za-z0-9_-]{1,256}$/.test(value)) throw new Error();
        const decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
        if (!Number.isSafeInteger(decoded.offset) || decoded.offset < 0 || (versionId ? decoded.versionId !== versionId : decoded.versionId !== undefined)
            || versionId && (decoded.sourceProjectId !== filter.sourceProjectId || decoded.classification !== filter.classification)) throw new Error();
        return decoded.offset;
    } catch { fail('カーソルが正しくありません。', 400); }
}

// API seam over a validated v2 provider. The provider owns manifest, snapshot,
// and diff validation; this layer scopes every operation to authenticated project.
export function createLedgerV2Api({ provider, now = () => new Date().toISOString(), id = () => `workspace-${randomUUID()}` }) {
    const projectDirectives = async (projectId, versionId, project = null) => {
        const loaded = await provider.getVersion(projectId, versionId);
        if (!loaded) return null;
        const allowed = new Set(project?.authorizedSourceProjectIds || []);
        const directives = loaded.directives.map(directive => {
            const sourceProjectId = typeof directive.sourceProjectId === 'string' && allowed.has(directive.sourceProjectId) ? directive.sourceProjectId : null;
            const sourceProjectAttribution = sourceProjectId
                ? (directive.sourceProjectAttribution === 'inferred' ? 'inferred' : 'source') : 'unclassified';
            return { ...directive, sourceProjectId, sourceProjectAttribution };
        });
        return { ...loaded, directives };
    };
    return {
        async list(projectId, { limit = 50, cursor } = {}) {
            const parsedLimit = Number(limit);
            if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) fail('limit は1から100で指定してください。', 400);
            const offset = cursorDecode(cursor);
            const project = await provider.getProject(projectId);
            if (!project) return { schemaVersion: 2, latestVersionId: null, versions: [], nextCursor: null };
            const selected = project.versions.slice(offset, offset + parsedLimit);
            const versions = await Promise.all(selected.map(async version => {
                const loaded = await projectDirectives(projectId, version.id, project);
                const sourceProjectIds = [...new Set((loaded?.directives || []).filter(item => item.sourceProjectId).map(item => item.sourceProjectId))].sort();
                const unclassifiedCount = (loaded?.directives || []).filter(item => item.sourceProjectAttribution === 'unclassified').length;
                const { id, sequence, capturedAt, sourceCommit, captureKind, directiveCount, bytes, contentSha256 } = version;
                return { id, sequence, capturedAt, ...(sourceCommit ? { sourceCommit } : {}), ...(captureKind ? { captureKind } : {}), directiveCount, bytes, contentSha256, sourceProjectIds, unclassifiedCount };
            }));
            const nextOffset = offset + selected.length;
            return {
                schemaVersion: 2,
                latestVersionId: project.latestVersionId,
                authorizedSourceProjectIds: [...(project.authorizedSourceProjectIds || [])].sort(),
                versions,
                nextCursor: nextOffset < project.versions.length ? cursorEncode({ offset: nextOffset }) : null
            };
        },
        async get(projectId, versionId, { cursor, limit = 200, sourceProjectId, classification } = {}) {
            if (!v2VersionId.test(versionId || '')) fail('台帳の版が見つかりません。', 404);
            const parsedLimit = Number(limit);
            if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 1000) fail('limit は1から1000で指定してください。', 400);
            const project = await provider.getProject(projectId);
            const version = await projectDirectives(projectId, versionId, project);
            if (!version) fail('台帳の版が見つかりません。', 404);
            const allowed = new Set(project?.authorizedSourceProjectIds || []);
            if (sourceProjectId !== undefined && (typeof sourceProjectId !== 'string' || !allowed.has(sourceProjectId))) fail('台帳の版が見つかりません。', 404);
            if (classification !== undefined && classification !== 'unclassified') fail('分類フィルターが正しくありません。', 400);
            if (sourceProjectId !== undefined && classification !== undefined) fail('分類フィルターが正しくありません。', 400);
            const filter = sourceProjectId ? { sourceProjectId } : classification ? { classification } : {};
            const offset = cursorDecode(cursor, versionId, filter);
            const filtered = version.directives.filter(directive => sourceProjectId !== undefined
                ? directive.sourceProjectId === sourceProjectId
                : classification === 'unclassified' ? directive.sourceProjectAttribution === 'unclassified' : true);
            const directives = filtered.slice(offset, offset + parsedLimit);
            const nextOffset = offset + directives.length;
            const { id, sequence, capturedAt, sourceCommit, sourceBlobSha, captureKind, contentSha256, sha256, directiveCount, bytes } = version.version;
            return {
                version: { id, sequence, capturedAt, ...(sourceCommit ? { sourceCommit } : {}), ...(sourceBlobSha ? { sourceBlobSha } : {}), ...(captureKind ? { captureKind } : {}), contentSha256, sha256, directiveCount, bytes },
                directives,
                nextCursor: nextOffset < filtered.length ? cursorEncode({ versionId, offset: nextOffset, ...filter }) : null
            };
        },
        async diff(projectId, fromVersionId, toVersionId) {
            if (!v2VersionId.test(fromVersionId || '') || !v2VersionId.test(toVersionId || '')) fail('差分の版を指定してください。', 400);
            const result = await provider.getDiff(projectId, fromVersionId, toVersionId);
            if (!result) fail('台帳の版が見つかりません。', 404);
            return result;
        },
        async createWorkspace({ projectId, actor, state, sourceVersionId, confirm, idempotencyKey }) {
            if (!v2VersionId.test(sourceVersionId || '') || !/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey || '')) fail('入力形式が正しくありません。', 400);
            if (confirm !== true) fail('明示的な確認が必要です。', 400);
            if (!['designer', 'senior', 'supervisor'].includes(actor?.role)) fail('この操作は許可されていません。', 403);
            const source = await provider.getVersion(projectId, sourceVersionId);
            if (!source) fail('台帳の版が見つかりません。', 404);
            if (source.directives.some(directive => !/^[A-Za-z0-9._-]{1,120}$/.test(directive.id || '') || !/^[a-f0-9]{64}$/.test(source.recordHashes?.[directive.id] || ''))) fail('台帳版の検証が完了していません。', 503);
            const workspaces = state.ledgerWorkspaces ??= [];
            const keyMatch = workspaces.find(item => item.projectId === projectId && item.idempotencyKey === idempotencyKey);
            if (keyMatch) {
                if (keyMatch.sourceVersionId !== sourceVersionId) fail('この確認キーは別の版で使用済みです。', 409);
                return { workspaceId: keyMatch.id, sourceVersionId, state: keyMatch.state, createdAt: keyMatch.createdAt, created: false };
            }
            const existing = workspaces.find(item => item.projectId === projectId && item.sourceVersionId === sourceVersionId);
            if (existing) return { workspaceId: existing.id, sourceVersionId, state: existing.state, createdAt: existing.createdAt, created: false };
            const createdAt = now();
            const workspace = {
                id: id(), projectId, sourceVersionId,
                sourceContentSha256: source.version.contentSha256,
                state: 'draft', createdAt, createdBy: actor.id, idempotencyKey,
                entries: source.directives.map(directive => ({
                    directiveId: directive.id,
                    sourceRecordSha256: source.recordHashes?.[directive.id],
                    directive: structuredClone(directive), state: 'draft'
                })),
                events: [{ type: 'created-from-ledger-version', at: createdAt, actorId: actor.id }]
            };
            workspaces.push(workspace);
            return { workspaceId: workspace.id, sourceVersionId, state: workspace.state, createdAt, created: true };
        },
        async getWorkspace({ projectId, state, sourceVersionId }) {
            if (!v2VersionId.test(sourceVersionId || '')) fail('台帳の版が見つかりません。', 404);
            const workspace = (state.ledgerWorkspaces || []).find(item => item.projectId === projectId && item.sourceVersionId === sourceVersionId);
            return workspace ? structuredClone(workspace) : null;
        },
        async saveWorkspaceCorrection({ projectId, actor, state, workspaceId, directiveId, correction }) {
            return saveLedgerWorkspaceCorrection({ state, projectId, actor, workspaceId, directiveId, ...correction, now });
        }
    };
}

// Fictional integration provider for local tests only; production has no mapping
// or v2 provider until the approved mapping and Worker A implementation land.
export function createMockLedgerV2Provider({ projectId = 'fictional-project-a', directiveCount = 2, sourceProjectIds = ['fictional-source-a', 'fictional-source-b'] } = {}) {
    const versions = [1, 2].map(sequence => {
        const hash = sequence === 1 ? '1'.repeat(16) : '2'.repeat(16);
        return {
            id: `lv2_${'a'.repeat(12)}_${String(sequence).padStart(8, '0')}_${hash}`,
            sequence, capturedAt: `2026-01-0${sequence}T00:00:00.000Z`,
            sourceCommit: 'b'.repeat(40), directiveCount, bytes: directiveCount * 256,
            contentSha256: (sequence === 1 ? 'c' : 'd').repeat(64),
            sha256: (sequence === 1 ? 'e' : 'f').repeat(64),
            snapshotKey: `snapshots/${'a'.repeat(12)}/mock-${sequence}.json`
        };
    });
    const records = sequence => [
        { id: 'fixture-stable', kind: 'fact', text: '架空の共通指示。', scope: '試験範囲', source: 'fixture', topics: ['sample'] },
        sequence === 1
            ? { id: 'fixture-old', kind: 'fact', text: '架空の旧指示。', scope: '試験範囲', source: 'fixture', topics: ['sample'] }
            : { id: 'fixture-new', kind: 'require', text: '架空の新指示。', scope: '試験範囲', source: 'fixture', topics: ['sample'] },
        ...Array.from({ length: Math.max(0, directiveCount - 2) }, (_, index) => ({ id: `fixture-capacity-${String(index + 1).padStart(4, '0')}`, kind: 'fact', text: `架空の容量試験指示 ${index + 1}。`, scope: '架空の試験範囲', source: 'fixture', topics: ['sample'] }))
    ];
    const project = { projectId, mappingRevision: '9'.repeat(64), latestVersionId: versions[1].id, authorizedSourceProjectIds: sourceProjectIds, versions: [...versions].reverse() };
    return {
        async getProject(id) { return id === projectId ? project : null; },
        async getVersion(id, versionId) {
            const version = project.versions.find(item => item.id === versionId);
            if (!version || id !== projectId) return null;
            const directives = records(version.sequence).map((record, index) => ({
                ...record,
                sourceProjectId: index % 3 === 2 ? null : sourceProjectIds[index % sourceProjectIds.length],
                sourceProjectAttribution: index % 3 === 2 ? 'unclassified' : version.sequence === 1 ? 'inferred' : 'source'
            }));
            return { version: { ...version, snapshotKey: undefined }, directives, recordHashes: Object.fromEntries(directives.map(record => [record.id, '8'.repeat(64)])) };
        },
        async getDiff(id, fromVersionId, toVersionId) {
            if (id !== projectId || !project.versions.some(item => item.id === fromVersionId) || !project.versions.some(item => item.id === toVersionId)) return null;
            return {
                schemaVersion: 2, fromVersionId, toVersionId,
                counts: { added: 1, removed: 1, modified: 0, unchanged: 1 },
                added: records(2).filter(item => item.id === 'fixture-new'),
                removed: records(1).filter(item => item.id === 'fixture-old'),
                modified: [],
                unchanged: [{ id: 'fixture-stable', contentSha256: '7'.repeat(64) }]
            };
        }
    };
}
