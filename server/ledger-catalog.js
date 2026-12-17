import { createHash, randomUUID } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { z } from 'zod';
import { MAX_LEDGER_BYTES, parseLedger } from '../shared/directives.js';
import { saveLedgerWorkspaceCorrection } from '../shared/domain.js';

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
const cursorEncode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
function cursorDecode(value, versionId) {
    if (!value) return 0;
    try {
        if (!/^[A-Za-z0-9_-]{1,256}$/.test(value)) throw new Error();
        const decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
        if (!Number.isSafeInteger(decoded.offset) || decoded.offset < 0 || (versionId ? decoded.versionId !== versionId : decoded.versionId !== undefined)) throw new Error();
        return decoded.offset;
    } catch { fail('カーソルが正しくありません。', 400); }
}

// API seam over a validated v2 provider. The provider owns manifest, snapshot,
// and diff validation; this layer scopes every operation to authenticated project.
export function createLedgerV2Api({ provider, now = () => new Date().toISOString(), id = () => `workspace-${randomUUID()}` }) {
    return {
        async list(projectId, { limit = 50, cursor } = {}) {
            const parsedLimit = Number(limit);
            if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) fail('limit は1から100で指定してください。', 400);
            const offset = cursorDecode(cursor);
            const project = await provider.getProject(projectId);
            if (!project) return { schemaVersion: 2, latestVersionId: null, versions: [], nextCursor: null };
            const selected = project.versions.slice(offset, offset + parsedLimit);
            const nextOffset = offset + selected.length;
            return {
                schemaVersion: 2,
                latestVersionId: project.latestVersionId,
                versions: selected.map(({ id, sequence, capturedAt, sourceCommit, directiveCount, bytes, contentSha256 }) => ({ id, sequence, capturedAt, sourceCommit, directiveCount, bytes, contentSha256 })),
                nextCursor: nextOffset < project.versions.length ? cursorEncode({ offset: nextOffset }) : null
            };
        },
        async get(projectId, versionId, { cursor, limit = 200 } = {}) {
            if (!v2VersionId.test(versionId || '')) fail('台帳の版が見つかりません。', 404);
            const parsedLimit = Number(limit);
            if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 1000) fail('limit は1から1000で指定してください。', 400);
            const version = await provider.getVersion(projectId, versionId);
            if (!version) fail('台帳の版が見つかりません。', 404);
            const offset = cursorDecode(cursor, versionId);
            const directives = version.directives.slice(offset, offset + parsedLimit);
            const nextOffset = offset + directives.length;
            const { id, sequence, capturedAt, sourceCommit, sourceBlobSha, contentSha256, sha256, directiveCount, bytes } = version.version;
            return {
                version: { id, sequence, capturedAt, sourceCommit, ...(sourceBlobSha ? { sourceBlobSha } : {}), contentSha256, sha256, directiveCount, bytes },
                directives,
                nextCursor: nextOffset < version.directives.length ? cursorEncode({ versionId, offset: nextOffset }) : null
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
export function createMockLedgerV2Provider({ projectId = 'fictional-project-a', directiveCount = 2 } = {}) {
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
    const project = { projectId, mappingRevision: '9'.repeat(64), latestVersionId: versions[1].id, versions: [...versions].reverse() };
    return {
        async getProject(id) { return id === projectId ? project : null; },
        async getVersion(id, versionId) {
            const version = project.versions.find(item => item.id === versionId);
            if (!version || id !== projectId) return null;
            const directives = records(version.sequence);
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
