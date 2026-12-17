import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { z } from 'zod';
import { MAX_LEDGER_BYTES, parseLedger } from '../shared/directives.js';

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
