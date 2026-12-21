import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalLedgerPreviewApi, createLocalLedgerPreviewProvider } from '../server/ledger-catalog.js';
import { createLocalLedgerAgentAdvice, installLocalLedgerAgentAdvice } from '../server/agent-advice.js';
import { makeLongSyntheticFields } from './agent-advice-long-fixture.js';

const env = { DEPLOYMENT_PROVIDER: 'local-preview', AGENT_MODEL_URL: 'http://127.0.0.1:11434/v1', AGENT_MODEL: 'fixture-model', AGENT_API_KEY: '' };
const versionId = `localpv_${'a'.repeat(64)}`;
const rows = [
    { id: 'dir-0001', kind: 'require', text: 'Synthetic target instruction.', scope: 'Synthetic assembly', topics: ['synthetic'], source: 'Fixture A', project_id: 'source-a' },
    { id: 'dir-0002', kind: 'require', text: 'Synthetic comparison instruction.', scope: 'Synthetic assembly', topics: ['synthetic'], source: 'Fixture B', project_id: 'source-a' },
    { id: 'dir-0004', kind: 'require', text: 'Synthetic archive instruction for retrieval.', scope: 'Synthetic archive', topics: ['archive'], source: 'Fixture D', project_id: 'source-a' },
    { id: 'dir-0003', kind: 'require', text: 'Other authorized source instruction.', scope: 'Other', topics: [], source: 'Fixture C', project_id: 'source-b' }
];
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : value && typeof value === 'object'
    ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value);
const sha = value => createHash('sha256').update(value).digest('hex');

async function start(t, responder = null, { realInference = false, nativeOllama = realInference, records = rows } = {}) {
    const dataDir = await mkdtemp(join(tmpdir(), 'agent-advice-local-preview-'));
    const snapshotsDir = join(dataDir, 'snapshots');
    await mkdir(snapshotsDir);
    await writeFile(join(dataDir, 'state.json'), JSON.stringify({ revision: 0, payload: { ledgerWorkspaces: [], approvals: [] } }));
    const filename = 'expert_directives_20261218_01.json';
    const snapshot = JSON.stringify({ directives: records });
    await writeFile(join(snapshotsDir, filename), snapshot);
    const snapshotValue = JSON.parse(snapshot), contentSha256 = sha(canonical(snapshotValue)), rawSha256 = sha(snapshot);
    const sourceProjectCount = new Set(records.map(row => row.project_id).filter(Boolean)).size;
    const version = { versionId: `localpv_${contentSha256}`, filename, captureKind: 'dated', capturedAt: null, capturedDate: '2026-12-18', rawSha256, contentSha256,
        recordCount: records.length, sourceProjectCount, unclassifiedRecordCount: 0, sourceFiles: [{ filename, rawSha256, sourceBlobSha: 'a'.repeat(40) }], source: { sourceCommit: 'b'.repeat(40), sourceBlobSha: 'a'.repeat(40) } };
    const historicalFilename = 'expert_directives_historical.json';
    const historicalSnapshot = JSON.stringify({ directives: records.filter(row => row.id !== 'dir-0004') });
    await writeFile(join(snapshotsDir, historicalFilename), historicalSnapshot);
    const historicalValue = JSON.parse(historicalSnapshot), historicalContentSha256 = sha(canonical(historicalValue)), historicalRawSha256 = sha(historicalSnapshot);
    const historicalVersion = { versionId: `localpv_${historicalContentSha256}`, filename: historicalFilename, captureKind: 'historical', capturedAt: null, capturedDate: null,
        rawSha256: historicalRawSha256, contentSha256: historicalContentSha256, recordCount: historicalValue.directives.length, sourceProjectCount, unclassifiedRecordCount: 0,
        sourceFiles: [{ filename: historicalFilename, rawSha256: historicalRawSha256, sourceBlobSha: 'c'.repeat(40) }], source: { sourceCommit: 'd'.repeat(40), sourceBlobSha: 'c'.repeat(40) } };
    const identity = { schemaVersion: 1, format: 'abkp-local-preview-catalog', source: { repository: 'abist-co-ltd/catia-agent-pipeline', path: 'resources/expert_directives.json', ref: 'main' }, latestVersionId: version.versionId, versions: [historicalVersion, version] };
    await writeFile(join(dataDir, 'catalog.json'), JSON.stringify({ ...identity, catalogHash: sha(canonical(identity)) }));
    const sourceBefore = structuredClone(records);
    const workspaces = [{ id: 'workspace-fixture-1', projectId: 'internal-one', sourceProjectId: 'source-a', sourceVersionId: version.versionId, createdBy: 'author',
        entries: [{ directiveId: 'dir-0001' }] }];
    let calls = 0;
    const provider = createLocalLedgerPreviewProvider({ catalogPath: join(dataDir, 'catalog.json'), snapshotsDirectory: snapshotsDir, internalProjectId: 'internal-one',
        sourceToInternalProject: [{ sourceProjectId: 'source-a', internalProjectId: 'internal-one' }, { sourceProjectId: 'source-b', internalProjectId: 'internal-one' }] });
    const ledgerApi = createLocalLedgerPreviewApi({ provider });
    const app = express();
    app.use(express.json());
    app.use('/api', (req, _res, next) => { req.project = req.get('x-project') || 'internal-one'; req.actor = { id: req.get('x-actor') || 'author', role: req.get('x-role') || 'designer' }; next(); });
    const modelEnv = nativeOllama ? { ...env, AGENT_PROVIDER: 'ollama', AGENT_MODEL: 'qwen2.5:3b' } : env;
    const fetchImpl = realInference ? async (url, options) => {
        const response = await fetch(url, options);
        if (process.env.ABK_REAL_OLLAMA_TRACE === '1') {
            try {
                const requestBody = JSON.parse(options.body), requestContext = JSON.parse(requestBody.messages[1].content);
                const envelope = await response.clone().json();
                const content = JSON.parse(envelope.message?.content || '{}');
                const observations = Array.isArray(content.observations) ? content.observations : [];
                console.log('synthetic_ollama_shape', JSON.stringify({ stage: requestContext.stage, topKeys: Object.keys(content).sort(),
                    questionsType: Array.isArray(content.questions) ? 'array' : typeof content.questions, questionsCount: Array.isArray(content.questions) ? content.questions.length : null,
                    observations: observations.map(item => ({ keys: Object.keys(item || {}).sort(), textType: typeof item?.text, textLength: typeof item?.text === 'string' ? item.text.length : null,
                        evidenceCount: Array.isArray(item?.evidenceIds) ? item.evidenceIds.length : null,
                        evidenceItemTypes: Array.isArray(item?.evidenceIds) ? item.evidenceIds.map(id => typeof id) : null,
                        evidenceIdsKnown: Array.isArray(item?.evidenceIds) ? item.evidenceIds.every(id => requestContext.memories.some(memory => memory.memoryId === id)) : null })),
                    doneReason: envelope.done_reason, outputChars: envelope.message?.content?.length || 0 }));
            } catch { console.log('synthetic_ollama_shape', 'unparseable response'); }
        }
        return response;
    } : async (_url, options) => {
        calls++;
        const payload = JSON.parse(options.body);
        const context = JSON.parse(payload.messages[1].content);
        const answer = responder ? await responder(payload, context, calls, JSON.parse(options.body).messages[0].content) : { classification: 'insufficient', summary: 'Synthetic evidence is insufficient.', proposal: null,
            evidenceIds: [context.memories[0].memoryId], uncertainties: ['Synthetic uncertainty.'], checks: ['Synthetic check.'] };
        return new Response(JSON.stringify(nativeOllama
            ? { message: { role: 'assistant', content: JSON.stringify(answer) }, done: true, done_reason: 'stop', prompt_eval_count: 500, eval_count: 100 }
            : { choices: [{ message: { content: JSON.stringify(answer) } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const service = createLocalLedgerAgentAdvice({ ledgerApi, resolveWorkspace: async (project, workspaceId) => workspaces.find(item => item.id === workspaceId && item.projectId === project) || null, env: modelEnv, fetchImpl });
    installLocalLedgerAgentAdvice(app, { ledgerApi, service });
    app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
    const server = createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(dataDir, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${server.address().port}/api`;
    const request = async (path, body, project, actor = {}) => {
        const response = await fetch(`${base}${path}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(project ? { 'x-project': project } : {}), ...(actor.id ? { 'x-actor': actor.id } : {}), ...(actor.role ? { 'x-role': actor.role } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
        return { status: response.status, data: await response.json() };
    };
    return { request, get calls() { return calls; }, sourceBefore, selectedVersionId: version.versionId,
        dataDir, sourcePath: join(snapshotsDir, filename), sourceBytes: Buffer.from(snapshot) };
}

const input = (selectedVersionId = versionId, extra = {}) => ({ ledgerVersionId: selectedVersionId, sourceProjectId: 'source-a', directiveId: 'dir-0001', version: 1, method: 'direct',
    relatedDirectiveIds: [], draft: { text: rows[0].text, scope: rows[0].scope, keywords: ['synthetic'], reason: '' }, question: '', ...extra });

const finalAnswer = evidenceIds => ({ classification: 'insufficient', summary: 'Synthetic evidence is insufficient.', proposal: null,
    evidenceIds, uncertainties: ['Synthetic uncertainty.'], checks: ['Synthetic check.'] });

test('real local qwen long-input V2 advice runs each method serially with bounded stages and cited synthetic evidence', {
    skip: process.env.ABK_REAL_OLLAMA !== '1', timeout: 600000
}, async t => {
    const long = makeLongSyntheticFields();
    const records = [
        { id: 'dir-0001', kind: 'require', text: long.target, scope: 'Synthetic assembly', topics: ['synthetic', 'assembly'], source: 'Fixture A', project_id: 'source-a' },
        { id: 'dir-0002', kind: 'require', text: long.neighbor, scope: 'Synthetic assembly comparison', topics: ['synthetic', 'comparison'], source: 'Fixture B', project_id: 'source-a' },
        ...['dir-0003', 'dir-0004', 'dir-0005', 'dir-0006'].map((id, index) => ({ id, kind: 'require', text: `${'Synthetic process check: verify a gauge before the fictional assembly step. '.repeat(10)} Synthetic record ${index + 3}.`, scope: 'Synthetic procedure', topics: ['synthetic', 'check'], source: `Fixture ${index + 3}`, project_id: 'source-a' }))
    ];
    const api = await start(t, null, { realInference: true, records });
    const summaries = [], failures = [];
    const methodsToRun = process.env.ABK_REAL_OLLAMA_METHOD ? [process.env.ABK_REAL_OLLAMA_METHOD] : ['direct', 'memgpt', 'ga'];
    for (const method of methodsToRun) {
        const result = await api.request('/agent-advice', {
            ledgerVersionId: api.selectedVersionId, sourceProjectId: 'source-a', directiveId: 'dir-0001', version: 1,
            method, relatedDirectiveIds: ['dir-0002'], draft: { text: long.target, scope: 'Synthetic assembly', keywords: ['synthetic', 'assembly'], reason: '' },
            question: method === 'memgpt' ? 'dir-0006 に書かれた後半の個別確認事項を読み、適用条件を説明してください。' : '固定比較記録と対象本文を参照し、未確定条件を確認してください。'
        });
        if (result.status !== 200) {
            failures.push({ method, status: result.status, error: result.data.error || 'request failed' });
            summaries.push({ method, status: result.status, error: result.data.error || 'request failed', calls: null, memoryReads: null, reflections: null });
            continue;
        }
        assert.equal(result.data.method, method);
        assert.equal(result.data.model, 'qwen2.5:3b');
        assert.ok(result.data.evidence.length > 0);
        assert.ok(result.data.evidence.every(item => ['dir-0001', 'dir-0002', 'dir-0003', 'dir-0004', 'dir-0005', 'dir-0006'].includes(item.directiveId)));
        assert.ok(result.data.usage.modelSteps.every(step => step.contextWindow === 8192));
        if (method === 'memgpt') assert.equal(result.data.usage.modelSteps[0].stage, 'memgpt', 'MemGPT may answer from its initially loaded working memory without an unnecessary read');
        else assert.ok(result.data.trace.some(step => step.step === (method === 'direct' ? 'direct' : 'reflection')));
        summaries.push({ method, model: result.data.model, calls: result.data.usage.calls, elapsedMs: result.data.usage.elapsedMs,
            stages: result.data.usage.modelSteps.map(step => ({ stage: step.stage, inputCharacters: step.inputCharacters, outputCharacters: step.outputCharacters,
                promptTokens: step.promptTokens, completionTokens: step.completionTokens, outputTokenLimit: step.outputTokenLimit, contextWindow: step.contextWindow,
                errorCategory: step.errorCategory || null })),
            memoryReads: result.data.trace.filter(step => step.step === 'read_memory').length,
            reflections: result.data.trace.filter(step => step.step === 'reflection').length });
    }
    console.log('synthetic_qwen_method_summary', JSON.stringify(summaries));
    assert.deepEqual(records, api.sourceBefore, 'real inference must not mutate the synthetic fixture');
    assert.deepEqual(failures, [], 'each real method must return a schema-valid answer or a safe actionable error');
});

test('local preview installs authenticated advice routes and cites only the selected immutable source context', async t => {
    const api = await start(t);
    const config = await api.request('/agent-advice/config');
    assert.equal(config.status, 200);
    assert.equal(config.data.enabled, true);
    const result = await api.request('/agent-advice', input(api.selectedVersionId));
    assert.equal(result.status, 200);
    assert.equal(result.data.advisory, true);
    assert.equal(result.data.ledgerVersionId, api.selectedVersionId);
    assert.equal(result.data.internalProjectId, 'internal-one', 'authorization identity comes from the authenticated request project');
    assert.equal(result.data.sourceProjectId, 'source-a');
    assert.deepEqual(result.data.evidence.map(item => item.directiveId), ['dir-0001']);
    assert.equal(api.calls, 1);
    assert.deepEqual(rows, api.sourceBefore, 'advice must not mutate source ledger records');
    assert.deepEqual(await readFile(api.sourcePath), api.sourceBytes, 'advice must preserve the stored immutable snapshot');
    assert.deepEqual(JSON.parse(await readFile(join(api.dataDir, 'state.json'), 'utf8')), { revision: 0, payload: { ledgerWorkspaces: [], approvals: [] } }, 'advice must not touch app approval state');
});

test('nested sourceContext works against the immutable local-preview catalog without creating a workspace', async t => {
    const api = await start(t);
    const result = await api.request('/agent-advice', {
        method: 'direct',
        sourceContext: { ledgerVersionId: api.selectedVersionId, sourceProjectId: 'source-a', directiveId: 'dir-0001', relatedDirectiveIds: [] },
        draft: { text: rows[0].text, scope: rows[0].scope, keywords: ['synthetic'], reason: '' }, question: 'Synthetic-only review.'
    });
    assert.equal(result.status, 200);
    assert.equal(result.data.ledgerVersionId, api.selectedVersionId);
    assert.equal(result.data.directiveId, 'dir-0001');
    assert.equal(api.calls, 1);
    assert.deepEqual(rows, api.sourceBefore);
    assert.deepEqual(await readFile(api.sourcePath), api.sourceBytes);
    assert.deepEqual(JSON.parse(await readFile(join(api.dataDir, 'state.json'), 'utf8')), { revision: 0, payload: { ledgerWorkspaces: [], approvals: [] } });
});

test('local preview advice fails closed on internal project, source project, version, directive, and evidence scope', async t => {
    const api = await start(t);
    assert.equal((await api.request('/agent-advice', input(api.selectedVersionId), 'internal-other')).status, 404);
    assert.equal((await api.request('/agent-advice', input(api.selectedVersionId, { sourceProjectId: 'unknown' }))).status, 404);
    assert.equal((await api.request('/agent-advice', input(api.selectedVersionId, { ledgerVersionId: `localpv_${'b'.repeat(64)}` }))).status, 404);
    assert.equal((await api.request('/agent-advice', input(api.selectedVersionId, { directiveId: 'dir-0003' }))).status, 404);
    assert.equal((await api.request('/agent-advice', input(api.selectedVersionId, { relatedDirectiveIds: ['dir-0003'] }))).status, 400);
    assert.equal(api.calls, 0, 'invalid context must be rejected before provider invocation');
    assert.deepEqual(rows, api.sourceBefore);
});

test('local direct advice sends the selected original and comparison records together in one call', async t => {
    const api = await start(t, (_payload, context) => {
        assert.equal(context.stage, 'direct');
        assert.deepEqual(context.memories.map(memory => memory.directiveId), ['dir-0001', 'dir-0002', 'dir-0004']);
        return finalAnswer([context.memories[0].memoryId, context.memories[1].memoryId]);
    });
    const result = await api.request('/agent-advice', input(api.selectedVersionId, { relatedDirectiveIds: ['dir-0002'] }));
    assert.equal(result.status, 200);
    assert.equal(api.calls, 1);
    assert.ok(result.data.trace.some(step => step.step === 'direct'));
    assert.deepEqual(result.data.evidence.map(item => item.directiveId), ['dir-0001', 'dir-0002']);
});

test('browser comparison payload resolves source scope and preserves draft and optional question', async t => {
    const api = await start(t, (_payload, context) => {
        assert.deepEqual(context.target, { memoryId: 'M1', directiveId: 'dir-0001' });
        assert.deepEqual(context.draft, { sameAsTargetMemoryId: 'M1', reason: 'Synthetic correction reason.',
            text: 'Synthetic edited draft.', scope: 'Synthetic revised scope', keywords: ['synthetic', 'edited'] });
        assert.equal(context.question, 'Synthetic user question?');
        assert.deepEqual(context.memories.map(memory => memory.directiveId), ['dir-0001', 'dir-0002', 'dir-0004']);
        assert.deepEqual(context.memories.slice(0, 2).map(memory => ({ memoryId: memory.memoryId, text: memory.text, scope: memory.scope })), [
            { memoryId: 'M1', text: 'Synthetic target instruction.', scope: 'Synthetic assembly' },
            { memoryId: 'M2', text: 'Synthetic comparison instruction.', scope: 'Synthetic assembly' }
        ]);
        return finalAnswer(context.memories.slice(0, 2).map(memory => memory.memoryId));
    });
    const result = await api.request('/agent-advice', {
        cardId: `source:${api.selectedVersionId}:dir-0001`, version: 1, method: 'direct', relatedCardIds: [`source:${api.selectedVersionId}:dir-0002`],
        draft: { text: 'Synthetic edited draft.', scope: 'Synthetic revised scope', keywords: ['synthetic', 'edited'], reason: 'Synthetic correction reason.' },
        question: 'Synthetic user question?'
    });
    assert.equal(result.status, 200);
    assert.equal(result.data.ledgerVersionId, api.selectedVersionId);
    assert.equal(result.data.internalProjectId, 'internal-one');
    assert.equal(result.data.sourceProjectId, 'source-a');
    assert.equal(result.data.directiveId, 'dir-0001');
    assert.equal(result.data.workspaceId, undefined);
    assert.deepEqual(result.data.evidence.map(item => item.directiveId), ['dir-0001', 'dir-0002']);
});

test('browser workspace card is resolved against authenticated workspace scope and retains workspace identity', async t => {
    const api = await start(t, (_payload, context) => {
        assert.deepEqual(context.target, { memoryId: 'M1', directiveId: 'dir-0001' });
        assert.deepEqual(context.draft, { sameAsTargetMemoryId: 'M1', reason: 'Synthetic workspace reason.',
            text: 'Synthetic workspace draft.', scope: 'Synthetic workspace scope', keywords: ['workspace'] });
        assert.equal(context.question, 'Synthetic workspace question.');
        assert.deepEqual(context.memories.map(memory => memory.directiveId), ['dir-0001', 'dir-0002', 'dir-0004']);
        assert.deepEqual(context.memories[0], {
            memoryId: 'M1', directiveId: 'dir-0001', version: 1, kind: 'current', status: 'source', timestamp: '',
            text: 'Synthetic target instruction.', scope: 'Synthetic assembly', keywords: ['synthetic'], note: '', source: 'Fixture A', truncated: false
        });
        return finalAnswer([context.memories[0].memoryId]);
    });
    const body = { cardId: 'workspace:workspace-fixture-1:dir-0001', version: 1, method: 'direct', relatedCardIds: [],
        draft: { text: 'Synthetic workspace draft.', scope: 'Synthetic workspace scope', keywords: ['workspace'], reason: 'Synthetic workspace reason.' },
        question: 'Synthetic workspace question.' };
    const result = await api.request('/agent-advice', body);
    assert.equal(result.status, 200);
    assert.equal(result.data.workspaceId, 'workspace-fixture-1');
    assert.equal(result.data.internalProjectId, 'internal-one');
    assert.equal(result.data.ledgerVersionId, api.selectedVersionId);
    assert.equal(result.data.sourceProjectId, 'source-a');
    assert.equal(result.data.directiveId, 'dir-0001');
    assert.equal((await api.request('/agent-advice', { ...body, cardId: 'workspace:workspace-other-1:dir-0001' })).status, 404);
    assert.equal(api.calls, 1);
});

test('local source and workspace advice enforce correction role and workspace ownership before model use', async t => {
    const api = await start(t);
    const sourceBody = { ledgerVersionId: versionId, sourceProjectId: 'source-a', directiveId: 'dir-0001', version: 1, method: 'direct',
        relatedDirectiveIds: [], draft: { text: 'Synthetic draft.', scope: 'Synthetic scope', keywords: ['synthetic'], reason: '' }, question: '' };
    const workspaceBody = { cardId: 'workspace:workspace-fixture-1:dir-0001', version: 1, method: 'direct', relatedCardIds: [],
        draft: { text: 'Synthetic workspace draft.', scope: 'Synthetic workspace scope', keywords: ['workspace'], reason: 'Synthetic reason.' }, question: '' };
    assert.equal((await api.request('/agent-advice', sourceBody, undefined, { id: 'it-user', role: 'it' })).status, 403, 'source advice follows the correction eligible role check');
    assert.equal((await api.request('/agent-advice', workspaceBody, undefined, { id: 'another-designer', role: 'designer' })).status, 403, 'workspace advice is limited to its creator');
    assert.equal((await api.request('/agent-advice', workspaceBody, undefined, { id: 'author', role: 'it' })).status, 403, 'workspace advice keeps the correction role check');
    assert.equal(api.calls, 0, 'unauthorized advice is rejected before provider invocation');
});

test('local advice repairs a missing model proposal reason using a separate validated local call', async t => {
    const api = await start(t, (_payload, context, call) => call === 1
        ? { classification: 'conflict', summary: 'Synthetic evidence supports checking this condition.', proposal: { text: 'Synthetic proposal.', scope: 'Synthetic assembly', keywords: ['synthetic'] },
            evidenceIds: [context.memories[0].memoryId], uncertainties: [], checks: ['Synthetic check.'] }
        : { reason: 'Synthetic evidence identifies the condition that the proposal addresses.' });
    const result = await api.request('/agent-advice', input(api.selectedVersionId));
    assert.equal(result.status, 200);
    assert.equal(api.calls, 2);
    assert.equal(result.data.usage.calls, 2);
    assert.equal(result.data.proposal.reason, 'Synthetic evidence identifies the condition that the proposal addresses.');
});

test('local MemGPT reads a cited same-scope source memory before answering', async t => {
    const api = await start(t, (_payload, context, call, system) => {
        assert.equal(context.stage, 'memgpt');
        if (call === 1) {
            assert.ok(system.includes('裸の回答JSONは無効です'));
            assert.ok(system.includes('catalog summaryは根拠ではなく'));
            assert.ok(!context.memories.some(memory => memory.directiveId === 'dir-0004'));
            assert.ok(context.catalog.some(memory => memory.directiveId === 'dir-0004'));
            return { action: 'read_memory', memoryIds: ['M3'] };
        }
        assert.ok(context.memories.some(memory => memory.directiveId === 'dir-0004'));
        return { action: 'answer', answer: finalAnswer(['M1', 'M3']) };
    });
    const result = await api.request('/agent-advice', input(api.selectedVersionId, { method: 'memgpt' }));
    assert.equal(result.status, 200);
    assert.equal(api.calls, 2);
    assert.ok(result.data.trace.some(step => step.step === 'read_memory' && step.ids.includes('source:dir-0004')));
    assert.deepEqual(result.data.evidence.map(item => item.directiveId), ['dir-0001', 'dir-0004']);
});

test('native local MemGPT fits 517 synthetic candidates to context budget and only reads listed unloaded evidence', async t => {
    const manyRecords = [rows[0], rows[1], ...Array.from({ length: 515 }, (_, index) => ({
        id: `dir-${String(index + 3).padStart(4, '0')}`, kind: 'require',
        text: `Synthetic long catalog record ${index + 3}. ${'fictional scope and process detail '.repeat(12)}`,
        scope: `Synthetic scope ${index + 3}`, topics: ['synthetic', 'fixture'], source: 'Synthetic catalog fixture', project_id: 'source-a'
    }))];
    let selectedId, selectedDirectiveId;
    const observed = [];
    const api = await start(t, (_payload, context, call) => {
        observed.push({ stage: context.stage, catalogCount: context.catalog?.length, catalogTruncated: context.catalogTruncated,
            loadedTarget: context.memories.some(memory => memory.directiveId === 'dir-0001'),
            loadedComparison: context.memories.some(memory => memory.directiveId === 'dir-0002'),
            loadedOverlap: context.catalog?.some(memory => context.memories.some(loaded => loaded.memoryId === memory.memoryId)) || false });
        if (call === 1) {
            selectedId = context.catalog?.[0]?.memoryId;
            selectedDirectiveId = context.catalog?.[0]?.directiveId;
            if (!selectedId) return finalAnswer(['M1']);
            return { action: 'read_memory', memoryIds: [selectedId] };
        }
        if (context.stage === 'memgpt-final') return finalAnswer(['M1']);
        return { action: 'answer', answer: finalAnswer(['M1', selectedId]) };
    }, { records: manyRecords, nativeOllama: true });
    const result = await api.request('/agent-advice', input(api.selectedVersionId, { method: 'memgpt', relatedDirectiveIds: ['dir-0002'] }));
    assert.equal(result.status, 200, JSON.stringify(observed));
    assert.ok(observed.every(item => item.stage === 'memgpt' && item.loadedTarget && item.loadedComparison && !item.loadedOverlap), JSON.stringify(observed));
    assert.ok(observed[0].catalogCount > 0 && observed[0].catalogCount < 517);
    assert.equal(observed[0].catalogTruncated, true);
    if (observed.length > 1) assert.equal(observed[1].catalogTruncated, true);
    assert.equal(result.data.usage.calls, 2);
    assert.equal(result.data.trace.filter(step => step.step === 'read_memory').length, 1);
    assert.ok(result.data.evidence.some(item => item.directiveId === 'dir-0001'));
    assert.ok(result.data.evidence.some(item => item.directiveId === selectedDirectiveId));
    assert.deepEqual(manyRecords, api.sourceBefore, 'bounded retrieval must not change the synthetic immutable ledger');
    assert.deepEqual(await readFile(api.sourcePath), api.sourceBytes);
});

test('native local MemGPT does not reread a memory already loaded into its working set', async t => {
    let selectedId;
    const api = await start(t, (_payload, context, call) => {
        if (context.stage === 'memgpt' && call === 1) {
            selectedId = context.catalog[0].memoryId;
            return { action: 'read_memory', memoryIds: [selectedId] };
        }
        if (context.stage === 'memgpt' && call === 2) {
            assert.ok(context.memories.some(memory => memory.memoryId === selectedId));
            assert.ok(!context.catalog.some(memory => memory.memoryId === selectedId));
            return { action: 'read_memory', memoryIds: [selectedId] };
        }
        assert.equal(context.stage, 'memgpt-final');
        return finalAnswer(['M1', selectedId]);
    }, { nativeOllama: true });
    const result = await api.request('/agent-advice', input(api.selectedVersionId, { method: 'memgpt' }));
    assert.equal(result.status, 200);
    assert.equal(result.data.usage.calls, 3);
    assert.equal(result.data.trace.filter(step => step.step === 'read_memory').length, 1);
    assert.ok(result.data.trace.some(step => step.step === 'retrieval_unavailable'));
});

test('local GA ranks same-scope evidence, reflects with citations, then generates a final answer', async t => {
    const api = await start(t, (_payload, context, call) => {
        if (call === 1) {
            assert.equal(context.stage, 'ga-reflect');
            assert.ok(context.memories.some(memory => memory.directiveId === 'dir-0004'));
            return { observations: [{ text: 'Synthetic archived context should be checked.', evidenceIds: ['M3'] }], questions: ['Synthetic question.'] };
        }
        assert.equal(context.stage, 'ga-final');
        assert.ok(context.reflection.observations.length);
        return finalAnswer(['M1', 'M3']);
    });
    const result = await api.request('/agent-advice', input(api.selectedVersionId, { method: 'ga' }));
    assert.equal(result.status, 200);
    assert.equal(api.calls, 2);
    assert.ok(result.data.trace.some(step => step.step === 'retrieval' && step.scores.length >= 3));
    assert.ok(result.data.trace.some(step => step.step === 'reflection' && step.ids.includes('source:dir-0004')));
    assert.deepEqual(result.data.evidence.map(item => item.directiveId), ['dir-0001', 'dir-0004']);
});
