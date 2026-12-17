import test from 'node:test';
import assert from 'node:assert/strict';
import { diffDirectives } from '../shared/ledger-diff.js';
import { recordSha256 } from '../shared/ledger-version-contract.js';

test('v2 diff sorts IDs and separates body and attribute changes with presence wrappers', () => {
  const diff = diffDirectives({ projectId: 'fictional-a', fromVersionId: 'v1', toVersionId: 'v2',
    fromDirectives: [{ id: 'same', text: 'same', scope: 'x' }, { id: 'change', text: 'old', scope: 'x' }, { id: 'gone', text: 'gone' }],
    toDirectives: [{ id: 'new', text: 'new' }, { id: 'same', text: 'same', scope: 'x' }, { id: 'change', text: 'new', scope: 'y', note: null }] });
  assert.deepEqual(diff.counts, { added: 1, removed: 1, modified: 1, unchanged: 1 });
  assert.deepEqual(diff.added.map(item => item.id), ['new']);
  assert.deepEqual(diff.removed.map(item => item.id), ['gone']);
  assert.deepEqual(diff.unchanged, [{ id: 'same', contentSha256: recordSha256({ id: 'same', text: 'same', scope: 'x' }) }]);
  assert.deepEqual(diff.modified[0], { id: 'change', text: { before: 'old', after: 'new' }, attributes: [
    { name: 'note', before: { present: false }, after: { present: true, value: null } },
    { name: 'scope', before: { present: true, value: 'x' }, after: { present: true, value: 'y' } },
  ] });
});

test('diff rejects duplicate/missing IDs and cross-project input', () => {
  const base = { projectId: 'a', fromVersionId: 'v1', toVersionId: 'v2', fromDirectives: [{ id: 'x' }], toDirectives: [{ id: 'x' }] };
  assert.throws(() => diffDirectives({ ...base, toDirectives: [{ id: 'x' }, { id: 'x' }] }), /duplicate/);
  assert.throws(() => diffDirectives({ ...base, toProjectId: 'b' }), /same project/);
});
