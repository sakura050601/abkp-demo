import { syntheticDirectives } from '../../ledger-fixtures.js';

export const CAPACITY_SIZES = Object.freeze([500, 501, 517, 1000]);
export const EXPLORATORY_SIZES = Object.freeze([2000]);

// 新旧版本对：等量新增/删除/正文变化/属性变化，其余不变。全部为虚构数据。
export function syntheticVersionPair(count, { changeEach = Math.max(1, Math.floor(count / 10)) } = {}) {
    const before = syntheticDirectives(count);
    const after = before.map((directive) => ({ ...directive }));
    for (let index = 0; index < changeEach; index += 1) {
        after[index].text = `${after[index].text} 改訂`;
        after[changeEach + index].scope = `${after[changeEach + index].scope} 改訂`;
    }
    const removedIds = new Set(before.slice(2 * changeEach, 3 * changeEach).map((directive) => directive.id));
    const kept = after.filter((directive) => !removedIds.has(directive.id));
    const added = syntheticDirectives(changeEach, { start: count + 1 });
    return {
        before, after: [...kept, ...added],
        expected: {
            added: changeEach, removed: changeEach, modified: 2 * changeEach,
            unchanged: count - 3 * changeEach
        }
    };
}

export function maxFieldDirective(id, size = 4000) {
    const filler = 'あ'.repeat(size);
    return { id, kind: 'require', text: filler, scope: filler, source: 'fixture-max', topics: ['max'] };
}

export function ledgerBytes(directives) {
    return Buffer.byteLength(JSON.stringify({ directives }), 'utf8');
}
