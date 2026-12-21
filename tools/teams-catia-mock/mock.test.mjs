import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { once } from 'node:events';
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
  mock.approve(fixture.requestId, 'fictional-approver-ken');
  assert.equal(mock.submit({ ...fixture }).request.executionStatus, 'awaiting_dispatch_confirmation');
  assert.throws(() => mock.submit({ ...fixture, partName: 'Changed fictional part' }), /reused with different content/);
});

test('execution cannot complete until a synthetic approver approves', () => {
  const mock = new MockCommunication();
  mock.submit(fixture);
  assert.throws(() => mock.confirmDispatch(fixture.requestId, true, 'fictional-dispatcher-yui'), /not awaiting dispatch confirmation/);
  const approved = mock.approve(fixture.requestId, 'fictional-approver-ken');
  assert.equal(approved.request.executionStatus, 'awaiting_dispatch_confirmation');
  assert.equal(approved.request.dispatchConfirmationStatus, 'awaiting_confirmation');
  const queued = mock.confirmDispatch(fixture.requestId, true, 'fictional-dispatcher-yui');
  assert.equal(queued.request.executionStatus, 'queued');
  assert.equal(queued.job.status, 'queued');
  const done = mock.complete(queued.job.jobId, 'succeeded', 'mock-result://fictional-project-cobalt/result-001');
  assert.equal(done.request.executionStatus, 'succeeded');
  assert.equal(done.request.resultReference, 'mock-result://fictional-project-cobalt/result-001');
});

test('rejected request cannot be approved or completed', () => {
  const mock = new MockCommunication();
  mock.submit(fixture);
  assert.equal(mock.reject(fixture.requestId, 'fictional-approver-ken').request.executionStatus, 'cancelled');
  assert.throws(() => mock.approve(fixture.requestId, 'fictional-approver-ken'), /not pending/);
  assert.throws(() => mock.confirmDispatch(fixture.requestId, true, 'fictional-dispatcher-yui'), /not awaiting dispatch confirmation/);
});

test('declined human dispatch creates no job and failed mock job stores only an error code', () => {
  const mock = new MockCommunication();
  mock.submit(fixture);
  mock.approve(fixture.requestId, 'fictional-approver-ken');
  const declined = mock.confirmDispatch(fixture.requestId, false, 'fictional-dispatcher-yui');
  assert.equal(declined.request.dispatchConfirmationStatus, 'declined');
  assert.equal(declined.request.executionStatus, 'cancelled');
  assert.equal(declined.job, null);

  const secondFixture = { ...fixture, requestId: 'req-fixture-plate-002', partName: 'Fictional Plate' };
  mock.submit(secondFixture);
  mock.approve(secondFixture.requestId, 'fictional-approver-ken');
  const queued = mock.confirmDispatch(secondFixture.requestId, true, 'fictional-dispatcher-yui');
  const failed = mock.complete(queued.job.jobId, 'failed', null, 'MOCK_TIMEOUT');
  assert.equal(failed.request.executionStatus, 'failed');
  assert.deepEqual(failed.job.result, { errorCode: 'MOCK_TIMEOUT' });
});

test('HTTP mock requires idempotency and enforces approval then explicit dispatch confirmation', async () => {
  const reservation = createNetServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const child = spawn(process.execPath, [path.join(root, 'server.mjs')], {
    cwd: path.resolve(root, '../..'),
    env: { ...process.env, TEAMS_CATIA_MOCK_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    let health;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try { health = await fetch(`${base}/health`); break; }
      catch { await new Promise((resolve) => setTimeout(resolve, 25)); }
    }
    assert.equal(health?.status, 200);
    assert.deepEqual(await health.json(), { status: 'ok', mode: 'synthetic-local-mock', teamsAdapter: 'disabled', catiaAdapter: 'disabled' });

    const noKey = await fetch(`${base}/requests`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(fixture) });
    assert.equal(noKey.status, 400);
    const submit = async (key, body) => fetch(`${base}/requests`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify(body) });
    const first = await submit('fixture-submit-001', fixture);
    assert.equal(first.status, 201);
    const replay = await submit('fixture-submit-001', fixture);
    assert.equal(replay.status, 201);
    assert.equal((await replay.json()).idempotentReplay, true);
    const conflict = await submit('fixture-submit-001', { ...fixture, partName: 'Other Fictional Part' });
    assert.equal(conflict.status, 409);

    const approve = await fetch(`${base}/requests/${fixture.requestId}/approval`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'fixture-approve-001' }, body: JSON.stringify({ decision: 'approve', actorId: 'fictional-approver-ken' }) });
    assert.equal(approve.status, 200);
    assert.equal((await approve.json()).request.executionStatus, 'awaiting_dispatch_confirmation');
    const confirm = await fetch(`${base}/requests/${fixture.requestId}/dispatch-confirmation`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'fixture-dispatch-001' }, body: JSON.stringify({ confirm: true, actorId: 'fictional-dispatcher-yui' }) });
    assert.equal(confirm.status, 202);
    const queued = await confirm.json();
    assert.equal(queued.job.status, 'queued');
    const mockResult = await fetch(`${base}/jobs/${queued.job.jobId}/mock-result`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'fixture-result-001' }, body: JSON.stringify({ outcome: 'succeeded', resultReference: 'mock-result://fictional-project-cobalt/result-001' }) });
    assert.equal(mockResult.status, 200);
    assert.equal((await mockResult.json()).request.executionStatus, 'succeeded');
  } finally {
    child.kill('SIGTERM');
    await once(child, 'exit');
  }
});
