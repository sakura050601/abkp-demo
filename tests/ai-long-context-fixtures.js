// Fictional, deterministic long-context ledger fixtures for the AI comparison acceptance suite.
// Nothing here is derived from real ledger data; only record shape and length ranges are modelled.
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const LONG_LIMITS = {
    text: [1500, 4200], scope: [180, 700], source: [120, 420], note: [300, 900], topics: [14, 30], history: [5, 12]
};

const clauses = [
    '架空部品Aの組付け前に、周辺の架空部品Bとの隙間を確認し、確認結果を試験記録欄に残す。',
    '架空工具Cの操作空間が不足する場合は、手順を分割し、各手順の前提条件を明記する。',
    '架空基準Dの許容範囲を超える場合は、設計担当へ差し戻し、判断が出るまで作業を保留する。',
    '架空条件Eでは保守作業の姿勢が変わるため、通常の組付けとは別の確認項目を用いる。',
    '数値は原資料の記載を転記し、換算や推測による補完を行わない。',
    '複数の架空資料で記述が食い違う場合は、適用する部品と作業場面を分けて整理する。',
    '例外として架空区分Fに該当する場合のみ、別途定めた確認手順に従う。',
    '改版時は旧記述との差分を明示し、旧版の承認履歴を引き継がない。'
];

function pad(seed, min, max, parts, joiner = '') {
    const target = min + ((seed * 7919) % (max - min));
    let out = '', i = seed;
    while (out.length < target) out += (out ? joiner : '') + parts[i++ % parts.length];
    return out;
}

export function longDirective(n, { prefix = 'long-', variant = '', project = 'synthetic-source-a' } = {}) {
    const id = `${prefix}${String(n).padStart(4, '0')}`;
    const mark = `【${id}${variant}】`;
    const topicCount = LONG_LIMITS.topics[0] + (n * 5) % (LONG_LIMITS.topics[1] - LONG_LIMITS.topics[0]);
    const historyCount = LONG_LIMITS.history[0] + (n * 3) % (LONG_LIMITS.history[1] - LONG_LIMITS.history[0]);
    return {
        id, kind: n % 3 ? 'require' : 'forbid',
        text: `${mark}` + pad(n, ...LONG_LIMITS.text, clauses.map((c, i) => `(${i + 1}) ${c}`), '\n') + `\n末尾マーカー:${id}${variant}-END`,
        scope: pad(n + 1, ...LONG_LIMITS.scope, ['架空組付け設計', '架空保守作業', '架空治具設計', '架空検査工程'], ' / '),
        source: pad(n + 2, ...LONG_LIMITS.source, ['合成資料 第1章', '合成資料 第2章 付録', '合成議事録 2026'], '; '),
        note: pad(n + 3, ...LONG_LIMITS.note, ['試験用の確認メモ。', '合成データのため実在しない。', '参照先の条件を再確認すること。'], ' '),
        topics: Array.from({ length: topicCount }, (_, i) => `合成トピック${(n + i) % 40}`),
        history: Array.from({ length: historyCount }, (_, i) => ({ date: `2026-0${1 + (i % 9)}-1${i % 9}`, text: `合成改訂${i + 1}: ${clauses[(n + i) % clauses.length]}` })),
        sourceProjectId: project, sourceProjectAttribution: 'source'
    };
}

export function longLedger(count, options = {}) {
    return { directives: Array.from({ length: count }, (_, i) => longDirective(i + 1, options)) };
}

// Version 2 changes record 1 only and re-uses ID long-0001, so version isolation can be observed.
export function longLedgerNextVersion(count, options = {}) {
    const ledger = longLedger(count, options);
    ledger.directives[0] = longDirective(1, { ...options, variant: '-v2' });
    return ledger;
}

export async function writeLongCatalog(directory, versions) {
    await mkdir(join(directory, 'snapshots'), { recursive: true });
    const out = [];
    for (const { date, ledger } of versions) {
        const bytes = Buffer.from(JSON.stringify(ledger, null, 2));
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const id = `ledger_${date}_${sha256.slice(0, 16)}`;
        const version = { id, label: date, date, filename: `expert_directives_${date}.json`, file: `snapshots/${id}.json`, sha256, gitBlobSha: 'b'.repeat(40), sourceCommit: 'c'.repeat(40), directiveCount: ledger.directives.length, bytes: bytes.length };
        await writeFile(join(directory, version.file), bytes);
        out.push(version);
    }
    out.sort((a, b) => b.date.localeCompare(a.date));
    const manifest = { schemaVersion: 1, catalogHash: createHash('sha256').update(JSON.stringify(out)).digest('hex'), latestVersionId: out[0].id, source: { repo: 'example/source', ref: 'main', directory: 'resources', commitSha: 'c'.repeat(40) }, versions: out };
    await writeFile(join(directory, 'index.json'), JSON.stringify(manifest));
    return manifest;
}
