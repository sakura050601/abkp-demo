import { z } from 'zod';

export const MAX_LEDGER_BYTES = 1024 * 1024;
const required = max => z.string().max(max).refine(value => value.trim().length > 0);
const tags = z.array(required(160)).max(80);
const directiveKind = z.enum(['forbid', 'require', 'rule', 'exercise', 'fact', 'reference']);
const record = (idLimit, v2 = false) => z.object({
    id: required(idLimit).refine(value => /^[A-Za-z0-9._-]+$/.test(value)),
    kind: v2 ? z.string().min(1).max(120) : directiveKind,
    text: required(12000),
    scope: required(500),
    source: required(6000),
    topics: tags,
    match: tags.optional(),
    reconfirmed: z.string().max(6000).optional(),
    violated_by: z.string().max(6000).nullable().optional(),
    note: z.string().max(6000).optional(),
    ...(v2 ? {
        status: z.string().max(32).optional(),
        superseded_by: z.string().max(120).optional(),
        superseded_note: z.string().max(2000).optional(),
        sourceProjectId: z.string().min(1).max(200).regex(/^(?:[A-Za-z0-9._-]{1,120}|\*)$/).optional()
    } : {})
}).strict();
const descriptions = z.record(z.string().max(100), z.string().max(6000));
const ledger = (maxDirectives, maxIdLength) => z.object({
    directives: z.array(record(maxIdLength)).min(1).max(maxDirectives),
    note: z.string().max(12000).optional(),
    incomplete: z.boolean().optional(),
    incomplete_reason: z.string().max(12000).optional(),
    kinds: descriptions.optional(),
    match_note: z.string().max(12000).optional(),
    sources: descriptions.optional()
}).strict();

function parseLedgerWithLimits(text, { maxBytes, maxDirectives, maxIdLength, v2 = false }) {
    const invalid = (message, status = 400) => Object.assign(new Error(message), { status });
    if (typeof text !== 'string') throw invalid('台帳 JSON を入力してください。');
    if (new TextEncoder().encode(text).length > maxBytes) throw invalid(`台帳 JSON は ${maxBytes} bytes 以下にしてください。`, 413);
    let data;
    try { data = JSON.parse(text.replace(/^\uFEFF/, '')); }
    catch { throw invalid('JSON の書式を確認してください。'); }
    const schema = v2 ? z.object({
        directives: z.array(record(maxIdLength, true)).min(1).max(maxDirectives),
        note: z.string().max(12000).optional(),
        incomplete: z.boolean().optional(),
        incomplete_reason: z.string().max(12000).optional(),
        kinds: descriptions.optional(),
        match_note: z.string().max(12000).optional(),
        sources: descriptions.optional()
    }).strict() : ledger(maxDirectives, maxIdLength);
    const result = schema.safeParse(data);
    if (!result.success) {
        const path = result.error.issues[0].path.join('.') || 'ルート';
        throw invalid(`台帳の項目が無効です: ${path}（directives は 1〜${maxDirectives} 件）`);
    }
    const ids = new Set();
    for (const { id } of result.data.directives) {
        if (ids.has(id)) throw invalid(`台帳内で指示 ID が重複しています: ${id}`);
        ids.add(id);
    }
    return result.data;
}

export function parseLedger(text) {
    return parseLedgerWithLimits(text, { maxBytes: MAX_LEDGER_BYTES, maxDirectives: 500, maxIdLength: 80 });
}

// V2 snapshots have their own contract limits and do not silently inherit the
// v1 parser's 500-record ceiling. This remains read-only and bounded locally.
export const MAX_LEDGER_V2_BYTES = 32 * 1024 * 1024;
export function parseLedgerV2(text) {
    return parseLedgerWithLimits(text, { maxBytes: MAX_LEDGER_V2_BYTES, maxDirectives: 10000, maxIdLength: 120, v2: true });
}

/** Local preview parser preserves sourceProjectId, unknown kinds, and valid JSON attrs. */
export function parseLocalPreviewLedger(text, { maxBytes = 64 * 1024 * 1024, maxDirectives = 100000 } = {}) {
    const invalid = (message, status = 400) => Object.assign(new Error(message), { status });
    if (typeof text !== 'string') throw invalid('Ledger JSON input is required.');
    if (new TextEncoder().encode(text).length > maxBytes) throw invalid(`Ledger JSON exceeds the local preview resource limit (${maxBytes} bytes).`, 413);
    let data;
    try { data = JSON.parse(text.replace(/^\uFEFF/, '')); }
    catch { throw invalid('Ledger JSON is malformed.'); }
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.directives) || data.directives.length < 1 || data.directives.length > maxDirectives) {
        throw invalid(`Ledger directives must contain 1 through ${maxDirectives} records.`, data?.directives?.length > maxDirectives ? 413 : 400);
    }
    const ids = new Set();
    for (const record of data.directives) {
        if (!record || typeof record !== 'object' || Array.isArray(record) || typeof record.id !== 'string' || !record.id.trim() || typeof record.kind !== 'string' || !record.kind.trim() || typeof record.text !== 'string') {
            throw invalid('Ledger directive is missing a valid id, kind, or text.');
        }
        if (ids.has(record.id)) throw invalid('Ledger contains duplicate directive IDs.');
        ids.add(record.id);
    }
    return data;
}

export const directiveKinds = { forbid: '禁止', require: '必須', rule: 'ルール', exercise: '演習', fact: '事実', reference: '参考' };
export function directiveKindLabel(kind) {
    return Object.hasOwn(directiveKinds, kind) ? `${directiveKinds[kind]} (${kind})` : `未分類 (${String(kind)})`;
}
