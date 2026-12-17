import assert from 'node:assert/strict';
import test from 'node:test';
import { CAPACITY_SIZES, EXPLORATORY_SIZES, ledgerBytes, maxFieldDirective, syntheticVersionPair } from './synthetic-ledger.js';

// 仅验证 QA 生成器本身；依赖产品实现的集成用例须在 A+B 整合 commit 上另行加入。
test('version pair has exact, ID-unique added/removed/modified/unchanged counts', () => {
    for (const size of [...CAPACITY_SIZES, ...EXPLORATORY_SIZES]) {
        const { before, after, expected } = syntheticVersionPair(size);
        const beforeIds = new Map(before.map((directive) => [directive.id, directive]));
        const afterIds = new Map(after.map((directive) => [directive.id, directive]));
        assert.equal(beforeIds.size, size);
        assert.equal(afterIds.size, after.length);
        const counts = { added: 0, removed: 0, modified: 0, unchanged: 0 };
        for (const id of afterIds.keys()) if (!beforeIds.has(id)) counts.added += 1;
        for (const [id, old] of beforeIds) {
            const next = afterIds.get(id);
            if (!next) counts.removed += 1;
            else if (JSON.stringify(old) !== JSON.stringify(next)) counts.modified += 1;
            else counts.unchanged += 1;
        }
        assert.deepEqual(counts, expected);
    }
});

test('max-field fixture is large and a 1000-record ledger crosses the legacy 1 MiB limit', () => {
    const records = Array.from({ length: 1000 }, (_, index) => maxFieldDirective(`max-${index}`, 400));
    assert.ok(ledgerBytes(records) > 1024 * 1024);
});
