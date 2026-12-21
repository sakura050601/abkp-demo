import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { MockCommunication, validateRequest } from './mock.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(await readFile(path.join(root, 'example-request.json'), 'utf8'));

test('accepts the synthetic request and rejects unexpected data', () => {
  assert.equal(validateRequest(fixture).projectId, 'fictional-project-cobalt');
  assert.throws(() => validateRequest({ ...fixture, extra: 'no' }), /unexpected field/);
  assert.throws(() => validateRequest({ ...fixture, dimensions: { length: -1 } }), /invalid dimensions/);
});

test('submission is idempotent for identical content and rejects changed content', () => {
  const mock = new MockCommunication();
  assert.deepEqual(mock.submit(fixture), mock.submit(fixture));
  assert.throws(() => mock.submit({ ...fixture, partName: 'Changed fictional part' }), /reused with different content/);
});

test('execution cannot complete until a synthetic approver approves', () => {
  const mock = new MockCommunication();
  mock.submit(fixture);
  assert.throws(() => mock.complete(fixture.requestId, 'mock-result/forbidden'), /only approved/);
  const approved = mock.approve(fixture.requestId, 'fictional-approver-ken');
  assert.equal(approved.request.executionStatus, 'queued');
  const done = mock.complete(fixture.requestId, 'mock-result://fictional-project-cobalt/result-001');
  assert.equal(done.request.executionStatus, 'succeeded');
  assert.equal(done.request.resultReference, 'mock-result://fictional-project-cobalt/result-001');
});

test('rejected request cannot be approved or completed', () => {
  const mock = new MockCommunication();
  mock.submit(fixture);
  assert.equal(mock.reject(fixture.requestId, 'fictional-approver-ken').request.executionStatus, 'cancelled');
  assert.throws(() => mock.approve(fixture.requestId, 'fictional-approver-ken'), /not pending/);
  assert.throws(() => mock.complete(fixture.requestId, 'mock-result://x/y'), /only approved/);
});
