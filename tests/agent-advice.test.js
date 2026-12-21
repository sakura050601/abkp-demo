import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentAdvice, prepareAdviceContext } from '../server/agent-advice.js';
import { createAgentProvider } from '../server/agent-provider.js';
import { apply, emptyState, demoUsers } from '../shared/domain.js';
import { syntheticDirectives, syntheticLedger } from './ledger-fixtures.js';
import { makeLongSyntheticFields } from './agent-advice-long-fixture.js';

const actor = demoUsers[0];
const env = {
    AGENT_MODEL_URL: 'http://127.0.0.1:11434/v1',
    AGENT_MODEL: 'test-model',
    AGENT_API_KEY: 'test-secret-not-for-browser'
};

function fixture() {
    const payload = emptyState();
    const directives = [
        { id: 'dir-0001', kind: 'require', text: '組付け前に工具の操作空間を確認する。', scope: '組付け', source: '試験用の設計標準 A', topics: ['工具', '組付け'], match: ['tool'] },
        { id: 'dir-0002', kind: 'require', text: '狭い場所では工具寸法を責任者に確認する。同じ現場条件かは未確認。', scope: '狭所の組付け', source: '試験用の現場確認 B', topics: ['工具', '組付け'], match: ['tool'] },
        { id: 'dir-0003', kind: 'forbid', text: '未確認の工具寸法を確定値として使用しない。', scope: '工具寸法', source: '試験用の安全確認 C', topics: ['工具'], match: ['tool'] }
    ];
    apply(payload, actor, demoUsers, 'import_directives', { ledger: JSON.stringify({ directives }), filename: 'expert_directives_2026-12-08.json', consent: true });
    for (const card of payload.cards) {
        card.ledgerVersionId = 'ledger_current';
        const raw = payload.raw.find(item => item.id === card.rawId);
        raw.source.ledgerVersionId = 'ledger_current';
    }
    const target = payload.cards.find(card => card.directive.id === 'dir-0001');
    const related = payload.cards.find(card => card.directive.id === 'dir-0002');
    const old = structuredClone(related);
    old.id = 'KC-other-ledger-version';
    old.rawId = 'RAW-other-ledger-version';
    old.ledgerVersionId = 'ledger_old';
    old.directive.text = 'OTHER_LEDGER_SECRET: 別の台帳の指示は参照対象外。';
    payload.cards.push(old);
    payload.raw.push({ id: old.rawId, owner: actor.id, text: JSON.stringify(old.directive), files: [], revision: 1, source: { provider: 'dated-ledger', ledgerVersionId: 'ledger_old', batchId: 'other-batch' } });
    const record = { revision: 3, payload };
    const input = { cardId: target.id, version: target.version, method: 'direct', relatedCardIds: [related.id], draft: { text: target.directive.text, scope: target.directive.scope, keywords: target.directive.topics, reason: '関連する指示の適用条件を確認' }, question: '同じ現場に適用してよいか確認したい。' };
    return { actor, project: 'project-one', record, input, target, related, old };
}

test('advice requires an editable owned card, a current version, and same-ledger comparison context', async () => {
    let calls = 0;
    const service = createAgentAdvice({ env, fetchImpl: async () => { calls++; throw new Error('Provider must not run for rejected input'); } });
    const state = fixture();
    await assert.rejects(service.run({ ...state, actor: demoUsers[1] }), error => error.status === 403);
    await assert.rejects(service.run({ ...state, input: { ...state.input, version: state.target.version + 1 } }), error => error.status === 409);
    await assert.rejects(service.run({ ...state, input: { ...state.input, relatedCardIds: [state.old.id] } }), error => error.status === 400 || error.status === 403);
    state.target.status = 'review';
    await assert.rejects(service.run(state), error => error.status === 403);
    assert.equal(calls, 0);
});

function response(value) {
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(value) } }], usage: { prompt_tokens: 100, completion_tokens: 40 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function nativeResponse(value) {
    return new Response(JSON.stringify({ message: { role: 'assistant', content: JSON.stringify(value) }, done: true, done_reason: 'stop', prompt_eval_count: 500, eval_count: 100 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function nativeScriptedProvider(responder) {
    const calls = [];
    return { calls, fetchImpl: async (_url, options) => {
        const body = JSON.parse(options.body);
        const context = JSON.parse(body.messages[1].content);
        calls.push({ body, context });
        return nativeResponse(await responder(context, calls.length - 1));
    } };
}

function scriptedProvider(responder) {
    const calls = [];
    const fetchImpl = async (url, options) => {
        const body = JSON.parse(options.body);
        assert.equal(body.model, env.AGENT_MODEL);
        const context = JSON.parse(body.messages[1].content);
        calls.push({ url: String(url), body, context });
        return response(await responder(context, calls.length - 1));
    };
    return { calls, fetchImpl };
}

function answer(context, extra = {}) {
    return {
        classification: 'scope_difference',
        summary: '狭所という適用条件を分け、工具寸法が不明な場合は責任者へ確認する案です。',
        proposal: { text: '組付け前に工具の操作空間を確認する。狭所では工具寸法を責任者に確認し、未確認の寸法を確定値として扱わない。', scope: '組付け（狭所の場合は追加確認）', keywords: ['工具', '組付け', '狭所'], reason: '共通の工具条件と狭所固有の確認条件を分けるため。' },
        evidenceIds: context.memories.map(memory => memory.memoryId).slice(0, 2),
        uncertainties: ['実際の工具寸法は未確認。'],
        checks: ['責任者に工具寸法と適用する現場条件を確認する。'],
        ...extra
    };
}

function addApprovedHistory(state, card, approvedVersion = 1, text = 'APPROVED_HISTORY: 狭所では有効な工具寸法を事前に確認する。') {
    const snapshot = structuredClone(card);
    snapshot.version = approvedVersion;
    snapshot.status = 'core';
    snapshot.versions = [];
    snapshot.directive.text = text;
    card.version = Math.max(card.version, approvedVersion + 1);
    state.record.payload.cores.push({ id: `CORE-${card.id}-${approvedVersion}`, cardId: card.id, approvedVersion, snapshot, approvers: ['reviewer', 'senior'], approvedAt: '2026-12-07T01:00:00.000Z' });
}

test('direct advice is read-only, references real supplied evidence, and caches only identical scoped input', async () => {
    const provider = scriptedProvider(context => answer(context));
    const service = createAgentAdvice({ env, fetchImpl: provider.fetchImpl });
    const state = fixture();
    const before = structuredClone(state.record);
    const result = await service.run(state);
    assert.deepEqual(state.record, before, 'generation must not save, approve, or alter any ledger data');
    assert.equal(result.method, 'direct');
    assert.equal(result.advisory, true);
    assert.equal(result.baseVersion, state.target.version);
    assert.equal(provider.calls.length, 1);
    assert.equal(provider.calls[0].context.stage, 'direct');
    assert.ok(result.evidence.length > 0);
    assert.ok(result.evidence.every(item => item.cardId !== state.old.id));
    assert.ok(!JSON.stringify(provider.calls).includes('OTHER_LEDGER_SECRET'));
    assert.ok(!JSON.stringify(result).includes(env.AGENT_API_KEY));
    const cached = await service.run(state);
    assert.equal(cached.cacheHit, true);
    assert.equal(provider.calls.length, 1);
    assert.equal(cached.contextHash, result.contextHash);
    const changedDraft = { ...state, input: { ...state.input, draft: { ...state.input.draft, text: state.input.draft.text + ' 工具の種類も確認する。' } } };
    const regenerated = await service.run(changedDraft);
    assert.equal(provider.calls.length, 2);
    assert.notEqual(regenerated.contextHash, result.contextHash);
    addApprovedHistory(state, state.related);
    state.record.revision++;
    const afterHistory = await service.run(state);
    assert.equal(provider.calls.length, 3);
    assert.notEqual(afterHistory.contextHash, result.contextHash, 'new authoritative history must invalidate the old advice');
});

test('insufficient evidence can return a useful question list without inventing a correction', async () => {
    const provider = scriptedProvider(context => answer(context, { classification: 'insufficient', proposal: null, summary: '工具寸法の一次資料がなく、修正内容を確定できません。' }));
    const result = await createAgentAdvice({ env, fetchImpl: provider.fetchImpl }).run(fixture());
    assert.equal(result.classification, 'insufficient');
    assert.equal(result.proposal, null);
    assert.ok(result.uncertainties.length > 0);
    assert.ok(result.checks.length > 0);
});

test('malformed model output is rejected instead of rendering arbitrary text as a suggestion', async () => {
    const service = createAgentAdvice({ env, fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: 'This is not the required structured JSON answer.' } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } }) });
    await assert.rejects(service.run(fixture()), error => error.status === 502);
});

test('a malformed direct answer gets one strict format retry and still validates evidence', async () => {
    const provider = scriptedProvider((context, index) => {
        if (index === 0) return { classification: 'conflict' };
        assert.equal(context.stage, 'direct-format-repair');
        return answer(context);
    });
    const result = await createAgentAdvice({ env, fetchImpl: provider.fetchImpl }).run(fixture());
    assert.equal(provider.calls.length, 2);
    assert.equal(result.method, 'direct');
    assert.equal(result.classification, 'scope_difference');
    assert.ok(result.evidence.length > 0);
    assert.ok(result.trace.some(step => step.step === 'format_retry'));
});

test('GA performs cited reflection before proposal and ignores unapproved version snapshots', async () => {
    const state = fixture();
    state.input.method = 'ga';
    addApprovedHistory(state, state.related);
    state.related.versions.push({ ...structuredClone(state.related), versions: [], directive: { ...state.related.directive, text: 'DRAFT_HISTORY_SECRET: 未承認の修正を正しい事実として扱わない。' }, status: 'draft' });
    const provider = scriptedProvider((context, index) => {
        if (index === 0) {
            assert.equal(context.stage, 'ga-reflect');
            assert.ok(context.memories.some(memory => memory.memoryId.startsWith('approved:')));
            return { observations: [{ text: '狭い現場という条件を別に扱う必要がある。', evidenceIds: context.memories.slice(0, 2).map(memory => memory.memoryId) }], questions: ['同じ工具と現場条件か。'] };
        }
        assert.equal(context.stage, 'ga-final');
        assert.equal(context.reflection.observations[0].text, '狭い現場という条件を別に扱う必要がある。');
        return answer(context);
    });
    const service = createAgentAdvice({ env, fetchImpl: provider.fetchImpl });
    const before = structuredClone(state.record);
    const result = await service.run(state);
    assert.equal(provider.calls.length, 2);
    assert.equal(result.usage.calls, 2);
    assert.deepEqual(state.record, before);
    assert.ok(!JSON.stringify(provider.calls).includes('DRAFT_HISTORY_SECRET'));
    assert.ok(result.trace.length >= 2);
});

test('local GA relocates only a single observation with top-level citations and validates those IDs', async () => {
    const state = fixture(); state.input.method = 'ga';
    const provider = nativeScriptedProvider(context => context.stage === 'ga-reflect'
        ? { observations: [{ text: '合成条件の確認が必要。' }], evidenceIds: [context.memories[0].memoryId], questions: [] }
        : answer(context));
    const result = await createAgentAdvice({ env: { ...env, DEPLOYMENT_PROVIDER: 'local-preview', AGENT_PROVIDER: 'ollama' }, fetchImpl: provider.fetchImpl }).run(state);
    assert.ok(result.trace.some(step => step.step === 'reflection'));
    assert.ok(result.trace.find(step => step.step === 'reflection').ids.length > 0);
    assert.ok(result.evidence.length > 0);
});

test('local GA does not relocate or accept top-level citations that are outside loaded memory', async () => {
    const state = fixture(); state.input.method = 'ga';
    const provider = nativeScriptedProvider(context => context.stage === 'ga-final' ? answer(context)
        : { observations: [{ text: '検証不能な引用。' }], evidenceIds: ['M999'], questions: [] });
    const result = await createAgentAdvice({ env: { ...env, DEPLOYMENT_PROVIDER: 'local-preview', AGENT_PROVIDER: 'ollama' }, fetchImpl: provider.fetchImpl }).run(state);
    assert.ok(!result.trace.some(step => step.step === 'reflection'));
    assert.ok(result.trace.some(step => step.step === 'reflection_unavailable'));
    assert.ok(!result.evidence.some(item => item.memoryId === 'M999'));
});

test('mock: GA retries one malformed reflection schema, then validates IDs before final generation', async () => {
    const state = fixture();
    state.input.method = 'ga';
    const provider = scriptedProvider(context => {
        if (context.stage === 'ga-reflect') return { observations: [{ text: '架空条件を区別する。' }], questions: [] };
        if (context.stage === 'ga-reflect-repair') return { observations: [{ text: '架空条件を区別する。', evidenceIds: [context.memories[0].memoryId] }], questions: [] };
        assert.equal(context.stage, 'ga-final');
        return answer(context);
    });
    const result = await createAgentAdvice({ env, fetchImpl: provider.fetchImpl, logger: { info() {}, warn() {} } }).run(state);
    assert.deepEqual(provider.calls.map(call => call.context.stage), ['ga-reflect', 'ga-reflect-repair', 'ga-final']);
    assert.equal(result.usage.calls, 3);
    assert.ok(result.trace.some(step => step.step === 'reflection'));
    assert.ok(result.evidence.length);
});

test('mock: GA uses strict cited final answer when reflection and its single repair remain malformed', async () => {
    const state = fixture();
    state.input.method = 'ga';
    const provider = scriptedProvider(context => {
        if (context.stage === 'ga-reflect' || context.stage === 'ga-reflect-repair') return { observations: [{ text: '欠けた振り返り' }], questions: [] };
        assert.equal(context.stage, 'ga-final');
        assert.equal(Object.hasOwn(context, 'reflection'), false);
        return answer(context, { classification: 'insufficient', proposal: null, summary: '振り返りを検証できず、最終確認が必要です。' });
    });
    const result = await createAgentAdvice({ env, fetchImpl: provider.fetchImpl }).run(state);
    assert.deepEqual(provider.calls.map(call => call.context.stage), ['ga-reflect', 'ga-reflect-repair', 'ga-final']);
    assert.equal(result.classification, 'insufficient');
    assert.equal(result.proposal, null);
    assert.ok(result.trace.some(step => step.step === 'reflection_unavailable'));
    assert.ok(result.evidence.length > 0);
});

test('mock: MemGPT skips malformed retrieval actions and returns only a strict answer over loaded evidence', async () => {
    const state = fixture();
    state.input.method = 'memgpt';
    const provider = scriptedProvider(context => {
        if (context.stage === 'memgpt') return { action: 'read_memory', memoryIds: 'not-an-array' };
        assert.equal(context.stage, 'memgpt-final');
        return answer(context, { classification: 'insufficient', proposal: null, summary: '読み込み指示の形式を確認できず、追加確認が必要です。' });
    });
    const result = await createAgentAdvice({ env, fetchImpl: provider.fetchImpl }).run(state);
    assert.deepEqual(provider.calls.map(call => call.context.stage), ['memgpt', 'memgpt-final']);
    assert.equal(result.classification, 'insufficient');
    assert.equal(result.proposal, null);
    assert.ok(result.trace.some(step => step.step === 'retrieval_unavailable'));
    assert.ok(result.evidence.every(item => provider.calls[0].context.memories.some(memory => memory.memoryId === item.memoryId)));
});

test('mock: invalid final schemas degrade to a cited insufficient answer without accepting model fields', async t => {
    for (const method of ['memgpt', 'ga']) await t.test(method, async () => {
        const state = fixture();
        state.input.method = method;
        const provider = scriptedProvider(context => method === 'ga'
            ? { observations: [{ text: 'malformed reflection' }], questions: [] }
            : { action: 'read_memory', memoryIds: 'malformed retrieval' });
        const result = await createAgentAdvice({ env, fetchImpl: provider.fetchImpl }).run(state);
        assert.equal(result.classification, 'insufficient');
        assert.equal(result.proposal, null);
        assert.deepEqual(result.evidence.map(item => item.memoryId), [provider.calls[0].context.target.memoryId]);
        assert.ok(result.trace.some(step => step.step === 'answer_unavailable'));
    });
});

test('MemGPT actually reads selected archival memory before answering', async () => {
    const state = fixture();
    state.input.method = 'memgpt';
    addApprovedHistory(state, state.related);
    let selected;
    const provider = scriptedProvider((context, index) => {
        assert.equal(context.stage, 'memgpt');
        if (index === 0) {
            selected = context.catalog.find(memory => memory.memoryId.startsWith('approved:')).memoryId;
            assert.ok(!context.memories.some(memory => memory.memoryId === selected));
            return { action: 'read_memory', memoryIds: [selected] };
        }
        assert.ok(context.memories.some(memory => memory.memoryId === selected && memory.text.includes('APPROVED_HISTORY')));
        return { action: 'answer', answer: answer(context, { evidenceIds: [context.target.memoryId, selected] }) };
    });
    const result = await createAgentAdvice({ env, fetchImpl: provider.fetchImpl }).run(state);
    assert.equal(provider.calls.length, 2);
    assert.ok(result.evidence.some(item => item.memoryId === selected));
    assert.ok(result.trace.some(item => item.ids?.includes(selected)));
});

test('MemGPT has a bounded retrieval window and a forced final response after two reads', async () => {
    const state = fixture();
    state.input.method = 'memgpt';
    addApprovedHistory(state, state.related, 1, 'FIRST_MEMORY: 旧条件を区別する。');
    addApprovedHistory(state, state.related, 2, 'SECOND_MEMORY: 新条件を確認する。');
    let first, second;
    const provider = scriptedProvider((context, index) => {
        if (index === 0) {
            const history = context.catalog.filter(memory => memory.memoryId.startsWith('approved:'));
            assert.ok(history.length >= 2);
            [first, second] = history.map(memory => memory.memoryId);
            return { action: 'read_memory', memoryIds: [first] };
        }
        if (index === 1) {
            assert.ok(context.memories.some(memory => memory.memoryId === first));
            return { action: 'read_memory', memoryIds: [second] };
        }
        assert.equal(index, 2);
        assert.equal(context.stage, 'memgpt-final');
        assert.ok(context.memories.some(memory => memory.memoryId === second));
        assert.ok(!context.memories.some(memory => memory.memoryId === first));
        return answer(context, { evidenceIds: [context.target.memoryId, second] });
    });
    const result = await createAgentAdvice({ env, fetchImpl: provider.fetchImpl }).run(state);
    assert.equal(provider.calls.length, 3);
    assert.equal(result.usage.calls, 3);
    assert.ok(result.evidence.some(item => item.memoryId === second));
    assert.ok(!result.evidence.some(item => item.memoryId === first));
});

test('fabricated or unread references and invalid reflection do not become usable advice', async t => {
    for (const method of ['direct', 'memgpt', 'ga']) {
        await t.test(method, async () => {
            const state = fixture();
            state.input.method = method;
            const provider = scriptedProvider(context => {
                if (method === 'memgpt') return { action: 'read_memory', memoryIds: ['outside-project-memory'] };
                if (method === 'ga') return { observations: [{ text: '根拠を捏造した観察', evidenceIds: ['outside-project-memory'] }], questions: [] };
                return answer(context, { evidenceIds: ['outside-project-memory'] });
            });
            await assert.rejects(createAgentAdvice({ env, fetchImpl: provider.fetchImpl }).run(state), error => error.status === 502);
            assert.equal(provider.calls.length, 1);
        });
    }
});

test('provider failures do not expose upstream secrets or fabricate successful output', async () => {
    const service = createAgentAdvice({ env, fetchImpl: async () => new Response(JSON.stringify({ error: `Authorization failed for ${env.AGENT_API_KEY}` }), { status: 401, headers: { 'Content-Type': 'application/json' } }) });
    await assert.rejects(service.run(fixture()), error => {
        assert.ok([502, 503].includes(error.status));
        assert.ok(!error.message.includes(env.AGENT_API_KEY));
        return true;
    });
});

test('missing model configuration is unavailable and never returns canned suggestions', async () => {
    let calls = 0;
    const service = createAgentAdvice({ env: {}, fetchImpl: async () => { calls++; throw new Error('Not configured'); } });
    assert.equal(service.config().enabled, false);
    await assert.rejects(service.run(fixture()), error => error.status === 503);
    assert.equal(calls, 0);
    assert.ok(!JSON.stringify(service.config()).includes('test-secret-not-for-browser'));
});

test('longer serial budgets apply only to isolated local preview with a validated loopback model endpoint', () => {
    const normal = { callTimeoutMs: 40000, runTimeoutMs: 90000, requestTimeoutMs: 95000, executionMode: 'parallel' };
    const local = { callTimeoutMs: 120000, runTimeoutMs: 300000, requestTimeoutMs: 305000, executionMode: 'serial' };
    for (const [endpoint, deployment, expected] of [
        ['http://127.0.0.1:11434/v1', 'local-preview', local],
        ['http://localhost:11434/v1', 'local-preview', local],
        ['http://[::1]:11434/v1', 'local-preview', local],
        ['http://127.0.0.1:11434/v1', undefined, normal],
        ['http://localhost:11434/v1', 'ecs', normal],
        ['https://models.example.test/v1', 'local-preview', normal],
        ['https://localhost.example.test/v1', 'local-preview', normal],
        ['https://127.0.0.1.example.test/v1', 'local-preview', normal],
        ['http://localhost.:11434/v1', 'local-preview', normal],
        ['http://private-user:private-password@localhost:11434/v1', 'local-preview', normal]
    ]) {
        const settings = { ...env, AGENT_MODEL_URL: endpoint, ...(deployment ? { DEPLOYMENT_PROVIDER: deployment } : {}) };
        const provider = createAgentProvider({ env: settings });
        assert.deepEqual(provider.limits, expected, `${deployment || 'unspecified'} / ${endpoint}`);
        const config = createAgentAdvice({ env: settings }).config();
        assert.equal(config.executionMode, expected.executionMode);
        assert.equal(config.requestTimeoutMs, expected.requestTimeoutMs);
        assert.ok(!JSON.stringify(config).includes(endpoint));
        assert.ok(!JSON.stringify(config).includes(env.AGENT_API_KEY));
        assert.ok(!JSON.stringify(config).includes('private-password'));
    }
});

test('local preview applies a bounded whole-method deadline across successive GA model calls', async t => {
    const timers = [];
    t.mock.method(AbortSignal, 'timeout', milliseconds => {
        const controller = new AbortController();
        timers.push({ milliseconds, controller });
        return controller.signal;
    });
    const state = fixture();
    state.input.method = 'ga';
    const before = structuredClone(state.record);
    let calls = 0;
    const service = createAgentAdvice({ env: { ...env, DEPLOYMENT_PROVIDER: 'local-preview' }, fetchImpl: async (_url, options) => {
        calls++;
        const context = JSON.parse(JSON.parse(options.body).messages[1].content);
        if (context.stage === 'ga-reflect') return response({ observations: [{ text: '適用する条件を区別する。', evidenceIds: [context.target.memoryId] }], questions: [] });
        assert.equal(context.stage, 'ga-final');
        assert.equal(timers[0].milliseconds, 300000);
        timers[0].controller.abort(new Error(`private timeout detail: ${env.AGENT_API_KEY}`));
        options.signal.throwIfAborted();
        assert.fail('the run deadline must reach an in-progress model call');
    } });
    await assert.rejects(service.run(state), error => error.status === 504 && !error.message.includes(env.AGENT_API_KEY));
    assert.equal(calls, 2);
    assert.deepEqual(timers.map(timer => timer.milliseconds), [300000, 120000, 120000]);
    assert.deepEqual(state.record, before);
});

test('cancelling a local preview run discards even an already-returning transport response and never caches it', async () => {
    const controller = new AbortController();
    const state = fixture();
    const before = structuredClone(state.record);
    let calls = 0;
    const service = createAgentAdvice({ env: { ...env, DEPLOYMENT_PROVIDER: 'local-preview' }, fetchImpl: async (_url, options) => {
        calls++;
        const context = JSON.parse(JSON.parse(options.body).messages[1].content);
        if (calls === 1) controller.abort(new Error(`private cancellation detail: ${env.AGENT_API_KEY}`));
        // This transport deliberately ignores abort, so the adapter must discard it.
        return response(answer(context));
    } });
    await assert.rejects(service.run({ ...state, signal: controller.signal }), error => error.status === 504 && !error.message.includes(env.AGENT_API_KEY));
    const retry = await service.run(state);
    assert.equal(calls, 2);
    assert.equal(retry.cacheHit, false, 'the cancelled response must not be cached');
    assert.deepEqual(state.record, before);
});

test('an already-cancelled local preview request does not contact the model', async () => {
    let calls = 0;
    const controller = new AbortController();
    controller.abort(new Error(`private cancellation detail: ${env.AGENT_API_KEY}`));
    const service = createAgentAdvice({ env: { ...env, DEPLOYMENT_PROVIDER: 'local-preview' }, fetchImpl: async () => { calls++; assert.fail('cancelled work must not contact the model'); } });
    await assert.rejects(service.run({ ...fixture(), signal: controller.signal }), error => error.status === 504 && !error.message.includes(env.AGENT_API_KEY));
    assert.equal(calls, 0);
});

test('identical concurrent requests share a run while separate projects cannot reuse cached advice', async () => {
    let release;
    const barrier = new Promise(resolve => { release = resolve; });
    const provider = scriptedProvider(async (context, index) => {
        if (index === 0) await barrier;
        return answer(context);
    });
    const service = createAgentAdvice({ env, fetchImpl: provider.fetchImpl });
    const state = fixture();
    const first = service.run(state);
    const duplicate = service.run(state);
    assert.equal(provider.calls.length, 1, 'double clicks should not spend twice on inference');
    release();
    const [one, two] = await Promise.all([first, duplicate]);
    assert.equal(one.runId, two.runId);
    assert.notEqual(one, two, 'callers must not receive a shared mutable result object');
    const otherProject = await service.run({ ...state, project: 'another-project-with-the-same-card-identifiers' });
    assert.equal(provider.calls.length, 2);
    assert.equal(otherProject.cacheHit, false);
    assert.notEqual(otherProject.runId, one.runId);
});

test('truncated notes preserve a later resolution and always disclose omitted evidence to the model and reader', async () => {
    const state = fixture();
    state.related.directive.note = '注記の冒頭：工具条件の食い違いを確認中。' + '過去の確認記録を継続する。'.repeat(120) + '【決着】有識者が別の現場条件だと確認した。';
    state.target.directive.text = '本文の冒頭。' + '工具の操作空間を確認する。'.repeat(65) + '本文末尾の適用条件。';
    state.input.draft.text = state.target.directive.text;
    assert.ok(state.related.directive.note.length > 1200);
    assert.ok(state.target.directive.text.length > 700 && state.target.directive.text.length < 12000);
    const provider = scriptedProvider(context => {
        const related = context.memories.find(memory => memory.cardId === state.related.id);
        assert.equal(related.truncated, true, 'a shortened note must mark the whole evidence record partial');
        assert.ok(related.note.startsWith('注記の冒頭'));
        assert.ok(related.note.endsWith('【決着】有識者が別の現場条件だと確認した。'));
        assert.ok(related.note.length < state.related.directive.note.length);
        const target = context.memories.find(memory => memory.cardId === state.target.id);
        assert.equal(target.truncated, false, 'a UI excerpt limit is separate from the model context limit');
        return answer(context, { evidenceIds: [target.memoryId, related.memoryId], uncertainties: [] });
    });
    const result = await createAgentAdvice({ env, fetchImpl: provider.fetchImpl }).run(state);
    const systemPrompt = provider.calls[0].body.messages[0].content;
    assert.match(systemPrompt, /truncated=true/);
    assert.match(systemPrompt, /全文確認なしに解消済み・未解決と断定しません/);
    assert.ok(result.uncertainties.some(value => value.includes('省略部分') && value.includes('決着')), 'the server adds the omitted-evidence caveat even when the model omits it');
    const relatedEvidence = result.evidence.find(item => item.cardId === state.related.id);
    assert.equal(relatedEvidence.truncated, true);
    assert.equal(relatedEvidence.excerptTruncated, true);
    const targetEvidence = result.evidence.find(item => item.cardId === state.target.id);
    assert.equal(targetEvidence.truncated, false);
    assert.equal(targetEvidence.excerptTruncated, true);
    assert.ok(targetEvidence.excerpt.startsWith('本文の冒頭。'));
    assert.ok(targetEvidence.excerpt.endsWith('本文末尾の適用条件。'));
});

test('local compact requests keep every loaded synthetic record and resolution while shrinking metadata and remapping evidence', async () => {
    const payload = emptyState();
    const directives = syntheticDirectives(60, { start: 100 });
    const targetDirective = directives.find(item => item.id === 'dir-0104');
    targetDirective.text = '対象本文。dir-0125 と dir-0149 の関連条件も参照する。' + '架空の長文試験記述を保持する。'.repeat(130);
    targetDirective.scope = '架空の広い試験範囲';
    targetDirective.topics = ['試験', '関連条件', '保持'];
    const relatedDirective = directives.find(item => item.id === 'dir-0125');
    relatedDirective.note = '架空の関連メモ。'.repeat(100);
    relatedDirective.source = 'fixture-related-source-' + 'sample-'.repeat(30);
    const resolutionDirective = directives.find(item => item.id === 'dir-0149');
    resolutionDirective.text = '後続の架空確認で適用条件の違いを記録した。';
    resolutionDirective.topics = ['関連条件', '確認'];
    apply(payload, actor, demoUsers, 'import_directives', { ledger: syntheticLedger(directives), consent: true });
    const target = payload.cards.find(card => card.directive.id === 'dir-0104');
    const related = payload.cards.find(card => card.directive.id === 'dir-0125');
    const input = { cardId: target.id, version: target.version, method: 'direct', relatedCardIds: [related.id], draft: { text: target.directive.text, scope: target.directive.scope, keywords: target.directive.topics, reason: '関連知識の食い違いを確認' }, question: '' };
    const state = { project: 'fictional-project-test', actor, record: { revision: 0, payload }, input };
    const before = structuredClone(state.record);
    const providerFor = () => scriptedProvider(context => answer(context, { classification: 'insufficient', proposal: null, evidenceIds: context.memories.map(memory => memory.memoryId) }));
    const standard = providerFor(), local = providerFor();
    await createAgentAdvice({ env, fetchImpl: standard.fetchImpl }).run(state);
    const result = await createAgentAdvice({ env: { ...env, DEPLOYMENT_PROVIDER: 'local-preview' }, fetchImpl: local.fetchImpl }).run(state);
    const original = standard.calls[0].context, compact = local.calls[0].context;
    assert.ok(JSON.stringify(compact).length < JSON.stringify(original).length * 0.8, 'compaction should materially reduce this synthetic payload without cutting knowledge');
    assert.equal(compact.memories.length, original.memories.length);
    assert.deepEqual(compact.memories.map(memory => memory.directiveId), original.memories.map(memory => memory.directiveId));
    for (const originalMemory of original.memories) {
        const memory = compact.memories.find(item => item.directiveId === originalMemory.directiveId && item.kind === originalMemory.kind && item.version === originalMemory.version);
        for (const key of ['text', 'scope', 'note', 'keywords', 'source', 'kind', 'status', 'timestamp', 'truncated']) assert.deepEqual(memory[key], originalMemory[key], `${originalMemory.directiveId}.${key} must be preserved`);
        assert.match(memory.memoryId, /^M\d+$/);
        assert.equal(Object.hasOwn(memory, 'cardId'), false);
        assert.equal(Object.hasOwn(memory, 'label'), false);
    }
    for (const id of ['dir-0104', 'dir-0125', 'dir-0149']) assert.ok(compact.memories.some(memory => memory.directiveId === id), `${id} and its resolution context must not be dropped`);
    assert.equal(Object.hasOwn(compact.target, 'text'), false);
    assert.equal(compact.draft.sameAsTargetMemoryId, compact.target.memoryId);
    assert.equal(Object.hasOwn(compact.draft, 'text'), false);
    assert.equal(Object.hasOwn(compact.draft, 'scope'), false);
    assert.equal(Object.hasOwn(compact.draft, 'keywords'), false);
    assert.ok(result.evidence.every(item => !/^M\d+$/.test(item.memoryId) && payload.cards.some(card => card.id === item.cardId)));
    assert.equal(result.contextHash, prepareAdviceContext(state.record, input, actor).fingerprint);
    assert.deepEqual(state.record, before);
});

test('mock: realistic long synthetic fields preserve distinct Direct, MemGPT and GA paths with privacy-safe diagnostics', async () => {
    const state = fixture();
    const fields = makeLongSyntheticFields();
    state.target.directive.text = fields.target;
    state.related.directive.text = fields.neighbor;
    state.related.directive.note = fields.note;
    state.input.draft.text = fields.target;
    addApprovedHistory(state, state.related);
    const diagnostics = [];
    const stages = [];
    let memgptSelected;
    const provider = nativeScriptedProvider((context, index) => {
        stages.push(context.stage);
        if (context.stage === 'ga-reflect') return { observations: [{ text: '架空の記録で条件を分ける。', evidenceIds: [context.target.memoryId] }], questions: [] };
        if (context.stage === 'memgpt' && index === 3) {
            const selected = context.catalog.find(memory => memory.memoryId.startsWith('M') && memory.kind === 'approved');
            assert.ok(selected);
            memgptSelected = selected.memoryId;
            assert.ok(!context.memories.some(memory => memory.memoryId === selected.memoryId));
            return { action: 'read_memory', memoryIds: [selected.memoryId] };
        }
        if (context.stage === 'memgpt') {
            assert.ok(context.memories.some(memory => memory.kind === 'approved'));
            assert.ok(context.memories.some(memory => memory.memoryId === memgptSelected));
            return { action: 'answer', answer: answer(context, { evidenceIds: [context.target.memoryId, memgptSelected] }) };
        }
        return answer(context);
    });
    const service = createAgentAdvice({ env: { ...env, DEPLOYMENT_PROVIDER: 'local-preview', AGENT_PROVIDER: 'ollama' }, fetchImpl: provider.fetchImpl,
        logger: { info: (_name, event) => diagnostics.push(event), warn: (_name, event) => diagnostics.push(event) } });
    for (const method of ['direct', 'ga', 'memgpt']) {
        state.input.method = method;
        const result = await service.run(state);
        assert.equal(result.method, method);
        assert.equal(result.usage.calls, method === 'direct' ? 1 : 2);
        assert.ok(result.evidence.length);
        assert.ok(result.usage.modelSteps.every(step => step.contextWindow === 8192 && step.promptTokens === 500 && step.completionTokens === 100));
    }
    assert.deepEqual(stages, ['direct', 'ga-reflect', 'ga-final', 'memgpt', 'memgpt']);
    for (const { body, context } of provider.calls) {
        const inputCharacters = body.messages[0].content.length + body.messages[1].content.length;
        assert.ok(inputCharacters + body.options.num_predict + 768 <= 8192, `${context.stage} must reserve output tokens and safety headroom`);
        assert.equal(body.options.num_ctx, 8192);
        assert.ok(context.memories.some(memory => memory.memoryId === context.target.memoryId));
        assert.ok(context.memories.some(memory => memory.directiveId === 'dir-0002'), `${context.stage} must retain the pinned comparison record`);
    }
    assert.equal(diagnostics.length, 3);
    for (const event of diagnostics) {
        assert.ok(['direct', 'ga', 'memgpt'].includes(event.method));
        assert.ok(event.elapsedMs >= 0);
        assert.ok(event.modelCallCount > 0);
        assert.ok(event.inputCharacters > 0);
        assert.ok(event.outputCharacters > 0);
        assert.ok(event.promptTokens > 0);
        assert.ok(event.completionTokens > 0);
        assert.equal(event.errorCategory, 'none');
        assert.equal(event.failingStage, null);
    }
    assert.ok(!JSON.stringify(diagnostics).includes(fields.target));
    assert.ok(!JSON.stringify(diagnostics).includes(fields.note));
    assert.ok(!JSON.stringify(diagnostics).includes(env.AGENT_API_KEY));
});

test('mock: MemGPT deduplicates repeated model-selected memory IDs before updating its bounded window', async () => {
    const state = fixture();
    state.input.method = 'memgpt';
    addApprovedHistory(state, state.related);
    let selected;
    const provider = scriptedProvider((context, index) => {
        if (index === 0) {
            selected = context.catalog.find(memory => memory.memoryId.startsWith('approved:')).memoryId;
            return { action: 'read_memory', memoryIds: [selected, selected] };
        }
        assert.equal(context.memories.filter(memory => memory.memoryId === selected).length, 1);
        return { action: 'answer', answer: answer(context, { evidenceIds: [context.target.memoryId, selected] }) };
    });
    const result = await createAgentAdvice({ env, fetchImpl: provider.fetchImpl }).run(state);
    assert.equal(result.usage.calls, 2);
    assert.equal(result.evidence.filter(item => item.memoryId === selected).length, 1);
});

test('mock: one method failure leaves other synthetic method results available and logs only a safe category', async () => {
    const logs = [];
    const service = createAgentAdvice({ env, logger: { info: (_name, event) => logs.push(event), warn: (_name, event) => logs.push(event) }, fetchImpl: async (_url, options) => {
        const context = JSON.parse(JSON.parse(options.body).messages[1].content);
        if (context.stage === 'direct') return new Response(JSON.stringify({ error: 'PRIVATE_SYNTHETIC_SENTINEL' }), { status: 500 });
        if (context.stage === 'ga-reflect') return response({ observations: [{ text: '合成条件を確認する。', evidenceIds: [context.target.memoryId] }], questions: [] });
        if (context.stage === 'memgpt') return response({ action: 'answer', answer: answer(context) });
        return response(answer(context));
    } });
    const requests = ['direct', 'ga', 'memgpt'].map(method => {
        const state = fixture();
        state.input.method = method;
        return service.run(state);
    });
    const results = await Promise.allSettled(requests);
    assert.equal(results[0].status, 'rejected');
    assert.equal(results[1].status, 'fulfilled');
    assert.equal(results[2].status, 'fulfilled');
    assert.ok(logs.some(event => event.method === 'direct' && event.errorCategory === 'upstream_http_error' && event.failingStage === 'direct'));
    assert.ok(!JSON.stringify(logs).includes('PRIVATE_SYNTHETIC_SENTINEL'));
});

test('mock: local context overflow retries with bounded excerpts and marks advice as partial', async () => {
    const state = fixture();
    const fields = makeLongSyntheticFields();
    state.target.directive.text = fields.target;
    state.related.directive.text = fields.neighbor;
    state.input.draft.text = fields.target;
    let calls = 0, originalLength = 0, compactLength = 0;
    const service = createAgentAdvice({ env: { ...env, DEPLOYMENT_PROVIDER: 'local-preview', AGENT_PROVIDER: 'ollama' }, logger: { info() {}, warn() {} }, fetchImpl: async (_url, options) => {
        calls++;
        const context = JSON.parse(JSON.parse(options.body).messages[1].content);
        if (calls === 1) {
            originalLength = context.memories.reduce((sum, memory) => sum + memory.text.length, 0);
            return new Response(JSON.stringify({ error: 'input length exceeds context length 8192' }), { status: 500 });
        }
        compactLength = context.memories.reduce((sum, memory) => sum + memory.text.length, 0);
        assert.ok(context.memories.some(memory => memory.truncated));
        return new Response(JSON.stringify({
            message: { role: 'assistant', content: JSON.stringify(answer(context)) },
            done: true,
            done_reason: 'stop'
        }), { headers: { 'content-type': 'application/json' } });
    } });
    const result = await service.run(state);
    assert.equal(calls, 2);
    assert.ok(compactLength < originalLength);
    assert.equal(result.usage.calls, 2);
    assert.ok(result.uncertainties.some(item => item.includes('省略部分')));
});

test('mock: one truncated local output retries once with less input and a larger output allowance', async () => {
    const state = fixture();
    const fields = makeLongSyntheticFields();
    state.target.directive.text = fields.target;
    state.related.directive.text = fields.neighbor;
    state.input.draft.text = fields.target;
    const bodies = [];
    const service = createAgentAdvice({ env: { ...env, DEPLOYMENT_PROVIDER: 'local-preview', AGENT_PROVIDER: 'ollama' }, logger: { info() {}, warn() {} }, fetchImpl: async (_url, options) => {
        const body = JSON.parse(options.body);
        bodies.push(body);
        if (bodies.length === 1) return new Response(JSON.stringify({ message: { content: '{"summary":"途中' }, done: true, done_reason: 'length', prompt_eval_count: 4000, eval_count: 2200 }), { status: 200 });
        const context = JSON.parse(body.messages[1].content);
        return nativeResponse(answer(context));
    } });
    const result = await service.run(state);
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0].options.num_predict, 2200);
    assert.ok(bodies[1].options.num_predict > bodies[0].options.num_predict);
    assert.ok(bodies[1].options.num_predict <= 3000);
    const inputSize = body => body.messages[0].content.length + body.messages[1].content.length;
    assert.ok(inputSize(bodies[1]) < inputSize(bodies[0]));
    assert.equal(result.usage.calls, 2);
    assert.equal(result.usage.modelSteps[0].errorCategory, 'truncated_output');
    assert.equal(result.usage.modelSteps[1].errorCategory, undefined);
    assert.ok(result.evidence.length);
});

test('local compact draft inherits only unchanged fields and preserves explicit edits', async () => {
    const state = fixture();
    state.input.draft.text += '狭所では追加確認を行う。';
    state.input.draft.keywords = ['工具', '狭所'];
    const provider = scriptedProvider(context => {
        assert.equal(context.draft.text, state.input.draft.text);
        assert.deepEqual(context.draft.keywords, state.input.draft.keywords);
        assert.equal(Object.hasOwn(context.draft, 'scope'), false);
        assert.equal(context.memories.find(item => item.memoryId === context.target.memoryId).text, state.target.directive.text);
        return answer(context);
    });
    await createAgentAdvice({ env: { ...env, DEPLOYMENT_PROVIDER: 'local-preview' }, fetchImpl: provider.fetchImpl }).run(state);
});

test('local GA still makes two calls with cited reflection and returns actual evidence identifiers', async () => {
    const state = fixture();
    addApprovedHistory(state, state.related);
    state.input.method = 'ga';
    let historicalAlias;
    const provider = scriptedProvider(context => {
        assert.ok(context.memories.every(memory => /^M\d+$/.test(memory.memoryId)));
        if (context.stage === 'ga-reflect') {
            historicalAlias = context.memories.find(memory => memory.kind === 'approved').memoryId;
            return { observations: [{ text: '承認済み履歴と現在の適用条件を区別する。', evidenceIds: [historicalAlias] }], questions: ['現在にも同じ条件が当てはまるか。'] };
        }
        assert.equal(context.stage, 'ga-final');
        assert.deepEqual(context.reflection.observations[0].evidenceIds, [historicalAlias], 'internal evidence identifiers must be encoded again for the model');
        return answer(context, { evidenceIds: [context.target.memoryId, historicalAlias] });
    });
    const result = await createAgentAdvice({ env: { ...env, DEPLOYMENT_PROVIDER: 'local-preview' }, fetchImpl: provider.fetchImpl }).run(state);
    assert.equal(provider.calls.length, 2);
    assert.equal(result.usage.calls, 2);
    assert.ok(result.evidence.some(item => item.cardId === state.related.id && item.status === 'approved-history'));
    assert.ok(result.trace.flatMap(step => step.ids || []).every(id => !/^M\d+$/.test(id)));
});

test('local MemGPT keeps real memory loading and replacement with compact catalog aliases', async t => {
    for (const readRounds of [1, 2]) await t.test(`${readRounds} read rounds`, async () => {
        const state = fixture();
        addApprovedHistory(state, state.related, 1, '過去の工具条件。'.repeat(30) + '【決着】別条件。');
        state.input.method = 'memgpt';
        let historyId, extraId;
        const provider = scriptedProvider((context, index) => {
            if (index === 0) {
                const history = context.catalog.find(item => item.kind === 'approved');
                historyId = history.memoryId;
                extraId = context.catalog.find(item => item.directiveId === 'dir-0003').memoryId;
                assert.ok(context.catalog.every(item => item.summary.length <= 80));
                assert.equal(history.summaryTruncated, true);
                assert.ok(history.summary.endsWith('【決着】別条件。'));
                assert.ok(!context.memories.some(item => item.memoryId === historyId));
                return { action: 'read_memory', memoryIds: [historyId] };
            }
            if (index === 1) {
                assert.ok(context.memories.some(item => item.memoryId === historyId && item.text.endsWith('【決着】別条件。')));
                if (readRounds === 1) return { action: 'answer', answer: answer(context, { evidenceIds: [context.target.memoryId, historyId] }) };
                return { action: 'read_memory', memoryIds: [extraId] };
            }
            assert.equal(context.stage, 'memgpt-final');
            assert.ok(context.memories.some(item => item.memoryId === extraId));
            assert.ok(!context.memories.some(item => item.memoryId === historyId), 'a second read replaces the first additional window');
            return answer(context, { evidenceIds: [context.target.memoryId, extraId] });
        });
        const result = await createAgentAdvice({ env: { ...env, DEPLOYMENT_PROVIDER: 'local-preview' }, fetchImpl: provider.fetchImpl }).run(state);
        assert.equal(provider.calls.length, readRounds + 1);
        assert.equal(result.usage.calls, readRounds + 1);
        assert.equal(result.trace.filter(step => step.step === 'read_memory').length, readRounds);
        assert.ok(result.evidence.every(item => !/^M\d+$/.test(item.memoryId)));
    });
});

test('local wire never accepts invalid final evidence and degrades invalid retrieval identifiers safely', async t => {
    for (const method of ['direct', 'ga', 'memgpt']) await t.test(method, async () => {
        const state = fixture();
        state.input.method = method;
        const provider = scriptedProvider(context => method === 'ga' ? { observations: [{ text: '不正な参照', evidenceIds: ['M999'] }], questions: [] }
            : method === 'memgpt' ? { action: 'read_memory', memoryIds: ['M999'] } : answer(context, { evidenceIds: ['M999'] }));
        const service = createAgentAdvice({ env: { ...env, DEPLOYMENT_PROVIDER: 'local-preview' }, fetchImpl: provider.fetchImpl });
        if (method === 'direct') {
            await assert.rejects(service.run(state), error => error.category === 'invalid_evidence');
        } else {
            const result = await service.run(state);
            assert.equal(result.classification, 'insufficient');
            assert.equal(result.proposal, null);
            assert.ok(result.evidence.length);
            assert.ok(result.trace.some(step => step.step === 'retrieval_unavailable' || step.step === 'reflection_unavailable'));
        }
    });
    const state = fixture();
    addApprovedHistory(state, state.related);
    state.input.method = 'memgpt';
    const provider = scriptedProvider(context => ({ action: 'answer', answer: answer(context, { evidenceIds: [context.catalog.find(item => item.kind === 'approved').memoryId] }) }));
    const unreadResult = await createAgentAdvice({ env: { ...env, DEPLOYMENT_PROVIDER: 'local-preview' }, fetchImpl: provider.fetchImpl }).run(state);
    assert.equal(unreadResult.classification, 'insufficient');
    assert.equal(unreadResult.proposal, null);
    assert.equal(unreadResult.evidence.length, 1);
});
