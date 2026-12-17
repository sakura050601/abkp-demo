import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, emptyState, demoUsers } from '../shared/domain.js';

async function freePort() {
    const server = createNetServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    await new Promise(resolve => server.close(resolve));
    return port;
}

test('HTTP advice is authenticated, read-only, and discards a result if the target changes during inference', { timeout: 30000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-advice-http-'));
    const payload = emptyState();
    apply(payload, demoUsers[0], demoUsers, 'import_directives', {
        ledger: JSON.stringify({ directives: [
            { id: 'dir-0001', kind: 'require', text: '組付け前に工具を確認する。', scope: '組付け', source: '試験資料 A', topics: ['工具'] },
            { id: 'dir-0002', kind: 'require', text: '狭所では工具寸法を責任者に確認する。', scope: '狭所', source: '試験資料 B', topics: ['工具'] }
        ] }), filename: 'test-ledger.json', consent: true
    });
    const target = payload.cards.find(card => card.directive.id === 'dir-0001');
    const related = payload.cards.find(card => card.directive.id === 'dir-0002');
    await writeFile(join(dir, 'state.json'), JSON.stringify({ revision: 0, payload }));
    let calls = 0, holdNext = false, signalHeld, releaseHeld;
    const provider = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        const context = JSON.parse(body.messages[1].content);
        calls++;
        if (holdNext) {
            holdNext = false;
            await new Promise(resolve => { releaseHeld = resolve; signalHeld(); });
        }
        const answer = {
            classification: 'scope_difference', summary: '狭所での追加確認条件を分けます。',
            proposal: { text: '組付け前に工具を確認する。狭所では工具寸法を責任者に確認する。', scope: '組付け（狭所は追加確認）', keywords: ['工具', '狭所'], reason: '狭所で必要な確認を明示するため。' },
            evidenceIds: context.memories.map(memory => memory.memoryId).slice(0, 2),
            uncertainties: ['実測寸法は未確認。'], checks: ['責任者に確認する。']
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }));
    });
    await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
    const port = await freePort();
    const child = spawn(process.execPath, ['server/index.js'], {
        env: { ...process.env, NODE_ENV: 'test', DEMO_MODE: 'true', DEMO_AUTH_BYPASS: 'false', DEMO_PASSWORD: 'test-password', PORT: String(port), DATA_DIR: dir, AGENT_MODEL_URL: `http://127.0.0.1:${provider.address().port}/v1`, AGENT_MODEL: 'test-model', AGENT_API_KEY: 'private-test-key' },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    t.after(async () => {
        releaseHeld?.();
        child.kill();
        if (child.exitCode === null) await new Promise(resolve => child.once('exit', resolve));
        provider.closeAllConnections();
        await new Promise(resolve => provider.close(resolve));
        await rm(dir, { recursive: true, force: true });
    });
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('API startup timeout')), 10000);
        child.stdout.on('data', bytes => { if (bytes.toString().includes('API ready')) { clearTimeout(timer); resolve(); } });
        child.once('exit', () => { clearTimeout(timer); reject(new Error('API exited before startup')); });
    });
    const request = async (path, token, body) => {
        const response = await fetch(`http://127.0.0.1:${port}/api${path}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
        return { status: response.status, data: await response.json() };
    };
    const input = { cardId: target.id, version: target.version, method: 'direct', relatedCardIds: [related.id], draft: { text: target.directive.text, scope: target.directive.scope, keywords: target.directive.topics, reason: '狭所の指示を比較' }, question: '' };
    assert.equal((await request('/agent-advice/config')).status, 401);
    assert.equal((await request('/agent-advice', null, input)).status, 401);
    const authorToken = (await request('/login', null, { userId: 'author', password: 'test-password' })).data.token;
    const reviewerToken = (await request('/login', null, { userId: 'reviewer', password: 'test-password' })).data.token;
    const config = await request('/agent-advice/config', authorToken);
    assert.equal(config.status, 200);
    assert.equal(config.data.enabled, true);
    assert.ok(!JSON.stringify(config.data).includes('private-test-key'));
    assert.equal((await request('/agent-advice', reviewerToken, input)).status, 403);
    assert.equal(calls, 0);
    const before = (await request('/state', authorToken)).data;
    const generated = await request('/agent-advice', authorToken, input);
    assert.equal(generated.status, 200);
    assert.equal(generated.data.advisory, true);
    assert.equal(calls, 1);
    const after = (await request('/state', authorToken)).data;
    assert.deepEqual(after, before, 'advice generation must not change revision, pending correction, raw text, events or approvals');

    // A draft is changed by an ordinary business command while the model is still
    // answering. The HTTP layer must not return advice for that obsolete target.
    holdNext = true;
    const held = new Promise(resolve => { signalHeld = resolve; });
    const pending = request('/agent-advice', authorToken, { ...input, question: 'この質問はキャッシュされていない。' });
    await held;
    const changed = await request('/commands', authorToken, { command: 'correct', revision: before.revision, payload: { id: target.id, version: target.version, text: target.directive.text + ' 実測寸法も確認する。', scope: target.directive.scope, keywords: target.directive.topics, reason: '推論中に担当者が別の修正を行った。' } });
    assert.equal(changed.status, 200);
    releaseHeld();
    const stale = await pending;
    assert.equal(stale.status, 409);
    const afterTargetEdit = (await request('/state', authorToken)).data;
    assert.equal(afterTargetEdit.payload.cards.find(card => card.id === target.id).version, 2);

    // Even when the edited target has not changed again, a referenced knowledge
    // card changing during the run invalidates that result's context fingerprint.
    holdNext = true;
    const relatedHeld = new Promise(resolve => { signalHeld = resolve; });
    const relatedPending = request('/agent-advice', authorToken, { ...input, version: 2, question: '関連知識の更新中の結果も破棄する。' });
    await relatedHeld;
    const relatedChange = await request('/commands', authorToken, { command: 'correct', revision: afterTargetEdit.revision, payload: { id: related.id, version: related.version, text: related.directive.text + ' 工具型式も併記する。', scope: related.directive.scope, keywords: related.directive.topics, reason: '比較対象の指示に確認項目を追加した。' } });
    assert.equal(relatedChange.status, 200);
    releaseHeld();
    assert.equal((await relatedPending).status, 409);
    const finalState = (await request('/state', authorToken)).data;
    assert.equal(finalState.payload.cards.find(card => card.id === target.id).version, 2);
    assert.equal(finalState.payload.cards.find(card => card.id === related.id).version, 2);
});

test('HTTP with no model reports unavailable without modifying the correction state', { timeout: 20000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-advice-unconfigured-'));
    const payload = emptyState();
    apply(payload, demoUsers[0], demoUsers, 'import_directives', { ledger: JSON.stringify({ directives: [{ id: 'dir-0001', kind: 'require', text: '作業前に工具を確認する。', scope: '組付け', source: '試験用', topics: ['工具'] }] }), consent: true });
    const target = payload.cards[0];
    await writeFile(join(dir, 'state.json'), JSON.stringify({ revision: 0, payload }));
    const port = await freePort();
    const child = spawn(process.execPath, ['server/index.js'], { env: { ...process.env, NODE_ENV: 'test', DEMO_MODE: 'true', DEMO_AUTH_BYPASS: 'true', DEMO_USER_ID: 'author', PORT: String(port), DATA_DIR: dir, AGENT_MODEL_URL: '', AGENT_MODEL: '', AGENT_API_KEY: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(async () => {
        child.kill();
        if (child.exitCode === null) await new Promise(resolve => child.once('exit', resolve));
        await rm(dir, { recursive: true, force: true });
    });
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('API startup timeout')), 10000);
        child.stdout.on('data', bytes => { if (bytes.toString().includes('API ready')) { clearTimeout(timer); resolve(); } });
        child.once('exit', () => { clearTimeout(timer); reject(new Error('API exited before startup')); });
    });
    const request = async (path, body) => {
        const response = await fetch(`http://127.0.0.1:${port}/api${path}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
        return { status: response.status, data: await response.json() };
    };
    const config = await request('/agent-advice/config');
    assert.equal(config.status, 200);
    assert.equal(config.data.enabled, false);
    const before = (await request('/state')).data;
    const result = await request('/agent-advice', { cardId: target.id, version: target.version, method: 'direct', relatedCardIds: [], draft: { text: target.directive.text, scope: target.directive.scope, keywords: target.directive.topics, reason: '' }, question: '' });
    assert.equal(result.status, 503);
    assert.equal(typeof result.data.error, 'string');
    assert.equal(Object.hasOwn(result.data, 'proposal'), false);
    assert.deepEqual((await request('/state')).data, before);
});
