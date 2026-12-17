import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const exampleDirective = {
    id: 'dir-0001', kind: 'require', text: '組付け前に周辺部品との干渉を確認する。',
    scope: '組付け設計', source: 'テスト用の設計台帳', topics: ['組付け', '干渉確認']
};

export function syntheticDirectives(count = 3, { start = 1, prefix = 'dir-' } = {}) {
    return Array.from({ length: count }, (_, index) => ({
        ...exampleDirective,
        id: `${prefix}${String(start + index).padStart(4, '0')}`,
        text: `架空の試験指示 ${start + index}。対象条件を確認する。`,
        scope: `試験範囲 ${start + index}`,
        source: `fixture-${start + index}`,
        topics: [`fixture-topic-${(start + index) % 7}`, '試験'],
        match: [`fixture-match-${(start + index) % 5}`]
    }));
}

export function syntheticLedger(directives = syntheticDirectives(3), metadata = {}) {
    return JSON.stringify({ ...metadata, directives });
}

export function graphFixtureDirectives() {
    return [
        {
            ...exampleDirective, id: 'dir-0075',
            text: '架空の条件Aと条件Bに食い違いがある。dir-0128 を参照。後続確認で決着した。',
            note: '試験用の確認メモ。解決済み。', topics: ['注記', '工具']
        },
        {
            ...exampleDirective, id: 'dir-0128',
            text: '架空の別条件を確認する。', topics: ['注記', '工具']
        },
        ...syntheticDirectives(8, { start: 200 })
    ];
}

export async function writeCatalogFixture(directory, entries = [
    { date: '2026-12-07', text: '初版：周辺部品との干渉を確認する。' },
    { date: '2026-12-08', text: '最新版：周辺部品と工具の操作空間を確認する。' }
]) {
    await mkdir(join(directory, 'snapshots'), { recursive: true });
    const versions = [];
    for (const entry of entries) {
        const ledger = { directives: [
            { ...exampleDirective, text: entry.text },
            { ...exampleDirective, id: 'dir-0002', kind: 'forbid', text: '未確認の寸法を確定値として使用しない。', scope: '寸法管理', topics: ['図面', '寸法'] }
        ] };
        const bytes = Buffer.from(JSON.stringify(ledger, null, 2));
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const id = `ledger_${entry.date}_${sha256.slice(0, 16)}`;
        const version = { id, label: entry.date, date: entry.date, filename: `expert_directives_${entry.date}.json`, file: `snapshots/${id}.json`, sha256, gitBlobSha: 'b'.repeat(40), sourceCommit: 'c'.repeat(40), directiveCount: ledger.directives.length, bytes: bytes.length };
        await writeFile(join(directory, version.file), bytes);
        versions.push(version);
    }
    versions.sort((a, b) => b.date.localeCompare(a.date));
    const manifest = { schemaVersion: 1, catalogHash: createHash('sha256').update(JSON.stringify(versions)).digest('hex'), latestVersionId: versions[0].id, source: { repo: 'example/source', ref: 'main', directory: 'resources', commitSha: 'c'.repeat(40) }, versions };
    await writeFile(join(directory, 'index.json'), JSON.stringify(manifest));
    return manifest;
}
