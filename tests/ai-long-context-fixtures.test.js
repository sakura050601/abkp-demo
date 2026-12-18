// FIXTURE-ONLY check: no browser, server, or model. Guards the synthetic data used by the acceptance suite.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { LONG_LIMITS, longLedger, longLedgerNextVersion, writeLongCatalog } from './ai-long-context-fixtures.js';

const within = (value, [min, max]) => value >= min && value <= max + 200;

test('long synthetic records stay inside realistic length ranges and are deterministic', () => {
    const a = longLedger(12), b = longLedger(12);
    assert.deepEqual(a, b);
    assert.equal(new Set(a.directives.map(d => d.id)).size, 12);
    for (const d of a.directives) {
        assert.ok(within(d.text.length, LONG_LIMITS.text), `${d.id} text ${d.text.length}`);
        assert.ok(within(d.scope.length, LONG_LIMITS.scope), `${d.id} scope`);
        assert.ok(within(d.source.length, LONG_LIMITS.source), `${d.id} source`);
        assert.ok(within(d.note.length, LONG_LIMITS.note), `${d.id} note`);
        assert.ok(d.topics.length >= LONG_LIMITS.topics[0] && d.topics.length <= LONG_LIMITS.topics[1]);
        assert.ok(d.history.length >= LONG_LIMITS.history[0] && d.history.length <= LONG_LIMITS.history[1]);
        assert.ok(d.text.endsWith(`${d.id}-END`), 'tail marker detects silent truncation');
    }
});

test('catalog writer produces two versions that differ only in record 1 with matching hashes', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'abkp-longctx-fixture-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const manifest = await writeLongCatalog(dir, [{ date: '2026-12-01', ledger: longLedger(4) }, { date: '2026-12-10', ledger: longLedgerNextVersion(4) }]);
    assert.equal(manifest.versions.length, 2);
    assert.equal(manifest.latestVersionId, manifest.versions[0].id);
    for (const v of manifest.versions) assert.equal(createHash('sha256').update(await readFile(join(dir, v.file))).digest('hex'), v.sha256);
    const [newer, older] = await Promise.all(manifest.versions.map(async v => JSON.parse(await readFile(join(dir, v.file), 'utf8'))));
    assert.notEqual(newer.directives[0].text, older.directives[0].text);
    assert.deepEqual(newer.directives.slice(1), older.directives.slice(1));
});
