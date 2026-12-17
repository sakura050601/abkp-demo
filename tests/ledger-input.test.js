import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLedger } from '../shared/directives.js';
import { assertLedgerProject } from '../server/ledger-catalog.js';
import { syntheticDirectives, syntheticLedger } from './ledger-fixtures.js';

test('fictional ledger fixtures cover valid, empty, malformed and duplicate-ID inputs', () => {
    const normal = syntheticLedger(syntheticDirectives(3));
    assert.equal(parseLedger(normal).directives.length, 3);
    assert.throws(() => parseLedger('{"directives":'), /書式/);
    assert.throws(() => parseLedger(syntheticLedger([])), /directives/);
    const [duplicate] = syntheticDirectives(1);
    assert.throws(() => parseLedger(syntheticLedger([duplicate, { ...duplicate }])), /重複/);
});

test('current parser accepts 500 directives and rejects 501 and 517 without truncation', () => {
    assert.equal(parseLedger(syntheticLedger(syntheticDirectives(500))).directives.length, 500);
    for (const count of [501, 517]) {
        assert.throws(
            () => parseLedger(syntheticLedger(syntheticDirectives(count))),
            error => error.status === 400 && /directives/.test(error.message),
            `${count} fictional records must fail at the existing parser limit`
        );
    }
});

test('project_id is not silently accepted; fictional project ledgers stay within the configured project boundary', () => {
    const projectOne = syntheticLedger(syntheticDirectives(2), { project_id: 'fictional-project-one' });
    const projectTwo = syntheticLedger(syntheticDirectives(2, { start: 10 }), { project_id: 'fictional-project-two' });
    assert.throws(() => parseLedger(projectOne), /台帳の項目が無効/);
    assert.throws(() => parseLedger(projectTwo), /台帳の項目が無効/);

    const projects = new Map([
        ['fictional-project-one', syntheticLedger(syntheticDirectives(1))],
        ['fictional-project-two', syntheticLedger(syntheticDirectives(1, { start: 10 }))]
    ]);
    assert.equal(parseLedger(projects.get('fictional-project-one')).directives[0].id, 'dir-0001');
    assert.equal(parseLedger(projects.get('fictional-project-two')).directives[0].id, 'dir-0010');
    assertLedgerProject('fictional-project-one', { projectId: 'fictional-project-one' });
    assertLedgerProject('fictional-project-two', { projectId: 'fictional-project-two' });
    assert.throws(() => assertLedgerProject('fictional-project-two', { projectId: 'fictional-project-one' }), { status: 403 });
});
