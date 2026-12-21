import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createServer } from 'node:http';
import { createLedgerV2Api, createMockLedgerV2Provider } from '../server/ledger-catalog.js';
import { createLocalLedgerAgentAdvice, installAgentAdvice } from '../server/agent-advice.js';

const projectId = 'fictional-project-a';
const sourceId = 'fictional-source-a';
const env = { DEPLOYMENT_PROVIDER: 'local-preview', AGENT_PROVIDER: 'ollama', AGENT_MODEL_URL: 'http://127.0.0.1:11434/v1', AGENT_MODEL: 'fixture-model', AGENT_API_KEY: '' };
const sourceContext = (versionId, extra = {}) => ({ ledgerVersionId: versionId, sourceProjectId: sourceId, directiveId: 'fixture-stable', relatedDirectiveIds: [], ...extra });
const draft = { text: '架空の草稿。', scope: '試験範囲', keywords: ['sample'], reason: '合成試験での理由。' };

async function setup(t) {
    const provider = createMockLedgerV2Provider({ projectId, directiveCount: 5 });
    const api = createLedgerV2Api({ provider });
    const versions = await api.list(projectId);
    const selectedVersionId = versions.latestVersionId;
    const original = await provider.getVersion(projectId, selectedVersionId);
    const state = { revision: 0, payload: { ledgerWorkspaces: [] } };
    const workspaces = [];
    const calls = [];
    const fetchImpl = async (_url, options) => {
        const request = JSON.parse(options.body);
        const context = JSON.parse(request.messages[1].content);
        calls.push(context);
        const answer = { classification: 'insufficient', summary: '合成根拠のみでは確定できません。', proposal: null,
            evidenceIds: [context.memories[0].memoryId], uncertainties: ['合成条件は未確認。'], checks: ['架空 fixture を確認する。'] };
        return new Response(JSON.stringify({ message: { content: JSON.stringify(answer) }, done: true, done_reason: 'stop' }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const app = express(); app.use(express.json());
    app.use('/api', (req, _res, next) => { req.project = req.get('x-project') || projectId; req.actor = { id: req.get('x-actor') || 'author', role: req.get('x-role') || 'designer' }; next(); });
    const sourceService = createLocalLedgerAgentAdvice({ ledgerApi: api,
        resolveWorkspace: async (requestedProject, id) => workspaces.find(item => item.id === id && item.projectId === requestedProject) || null, env, fetchImpl });
    installAgentAdvice(app, { read: async () => state, sourceLedgerApi: api, sourceService });
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
    const server = createServer(app); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
    const request = async (body, { project = projectId, actor = 'author', role = 'designer' } = {}) => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/agent-advice`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-project': project, 'x-actor': actor, 'x-role': role }, body: JSON.stringify(body) });
        return { status: response.status, data: await response.json() };
    };
    return { request, provider, api, selectedVersionId, original, workspaces, calls, state };
}

const requestBody = versionId => ({ method: 'direct', sourceContext: sourceContext(versionId), draft, question: '合成条件を確認してください。' });

test('sourceContext V2 advice returns validated envelope from the immutable source and leaves it unchanged', async t => {
    const fixture = await setup(t);
    const result = await fixture.request(requestBody(fixture.selectedVersionId));
    assert.equal(result.status, 200);
    assert.equal(result.data.advisory, true);
    assert.equal(result.data.internalProjectId, projectId);
    assert.equal(result.data.ledgerVersionId, fixture.selectedVersionId);
    assert.equal(result.data.sourceProjectId, sourceId);
    assert.equal(result.data.directiveId, 'fixture-stable');
    assert.deepEqual(result.data.evidence.map(item => item.directiveId), ['fixture-stable']);
    assert.equal(fixture.calls.length, 1);
    assert.deepEqual(await fixture.provider.getVersion(projectId, fixture.selectedVersionId), fixture.original);
});

test('sourceContext rejects unknown mapping, mismatched version/target, unauthorized project and role before inference', async t => {
    const fixture = await setup(t);
    const badSource = await fixture.request({ method: 'direct', sourceContext: { ...sourceContext(fixture.selectedVersionId), sourceProjectId: 'unmapped-source' }, draft });
    assert.equal(badSource.status, 404);
    const wrongVersionTarget = await fixture.request({ method: 'direct', sourceContext: sourceContext(`lv2_${'a'.repeat(12)}_00000001_${'1'.repeat(16)}`, { directiveId: 'fixture-new' }), draft });
    assert.equal(wrongVersionTarget.status, 404);
    assert.equal((await fixture.request(requestBody(fixture.selectedVersionId), { project: 'unknown-internal' })).status, 404);
    assert.equal((await fixture.request(requestBody(fixture.selectedVersionId), { role: 'it' })).status, 403);
    assert.equal(fixture.calls.length, 0);
});

test('sourceContext validates optional workspace project, source, version, target and owner without writing state', async t => {
    const fixture = await setup(t);
    const workspace = { id: 'workspace-fixture-123', projectId, sourceVersionId: fixture.selectedVersionId, createdBy: 'author',
        entries: [{ directiveId: 'fixture-stable', directive: { sourceProjectId: sourceId, sourceProjectAttribution: 'source' } }] };
    fixture.workspaces.push(workspace);
    const body = requestBody(fixture.selectedVersionId); body.sourceContext.workspaceId = workspace.id;
    const result = await fixture.request(body);
    assert.equal(result.status, 200);
    assert.equal(result.data.workspaceId, workspace.id);
    assert.deepEqual(fixture.state, { revision: 0, payload: { ledgerWorkspaces: [] } });
    assert.equal((await fixture.request(body, { actor: 'someone-else' })).status, 403);
    assert.deepEqual(await fixture.provider.getVersion(projectId, fixture.selectedVersionId), fixture.original);
});

test('sourceContext rejects contradictory legacy card/version/related IDs and never uses client source text', async t => {
    const fixture = await setup(t);
    const mismatchedCard = { ...requestBody(fixture.selectedVersionId), cardId: `source:${fixture.selectedVersionId}:fixture-new` };
    assert.equal((await fixture.request(mismatchedCard)).status, 400);
    const mismatchedComparison = { ...requestBody(fixture.selectedVersionId), relatedCardIds: [`source:${fixture.selectedVersionId}:fixture-new`] };
    assert.equal((await fixture.request(mismatchedComparison)).status, 400);
    const withClientRaw = { ...requestBody(fixture.selectedVersionId), directiveText: 'CLIENT_OVERRIDE_SENTINEL' };
    assert.equal((await fixture.request(withClientRaw)).status, 400);
    assert.equal(fixture.calls.length, 0);
});
