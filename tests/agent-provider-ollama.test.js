import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentProvider, resolveLocalPreviewAgentSettings } from '../server/agent-provider.js';

const env = {
    DEPLOYMENT_PROVIDER: 'local-preview', AGENT_PROVIDER: 'ollama',
    AGENT_MODEL_URL: 'http://127.0.0.1:11434/v1', AGENT_MODEL: 'qwen2.5:3b',
    AGENT_API_KEY: 'private-provider-key'
};
const payload = (text = '工具の操作空間を確認する。', stage = 'direct') => ({
    stage, target: { memoryId: 'M1', directiveId: 'dir-0001' },
    memories: [{ memoryId: 'M1', text }, { memoryId: 'M2', text: '比較先の指示。' }]
});
const nativeEnvelope = (answer = { classification: 'insufficient', proposal: null }, extra = {}) => ({
    message: { role: 'assistant', content: JSON.stringify(answer) }, done: true, done_reason: 'stop', ...extra
});
const jsonResponse = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

test('native local Ollama uses its same-origin chat endpoint with an explicit per-request context window', async () => {
    let observed;
    const metrics = [];
    const expected = { classification: 'insufficient', proposal: null };
    const provider = createAgentProvider({ env, fetchImpl: async (url, options) => {
        observed = { url, options, body: JSON.parse(options.body) };
        return jsonResponse(nativeEnvelope(expected, { prompt_eval_count: 310, eval_count: 62, total_duration: 2500000000, load_duration: 500000000, prompt_eval_duration: 1000000000, eval_duration: 800000000 }));
    } });
    assert.equal(provider.enabled, true);
    assert.equal(provider.protocol, 'ollama-native');
    assert.equal(provider.limits.executionMode, 'serial');
    assert.deepEqual(await provider.json('Return JSON.', payload(), { stage: 'direct', onMetrics: value => metrics.push(value) }), expected);
    assert.equal(observed.url, 'http://127.0.0.1:11434/api/chat');
    assert.equal(observed.options.redirect, 'error');
    assert.deepEqual(observed.body.options, { temperature: 0.2, num_ctx: 8192, num_predict: 2200 });
    assert.equal(observed.body.model, env.AGENT_MODEL);
    assert.equal(observed.body.format, 'json');
    assert.equal(observed.body.stream, false);
    assert.equal(Object.hasOwn(observed.body, 'max_tokens'), false);
    assert.equal(Object.hasOwn(observed.body, 'response_format'), false);
    assert.deepEqual(JSON.parse(observed.body.messages[1].content), payload());
    assert.equal(metrics[0].stage, 'direct');
    assert.equal(metrics[0].provider, 'ollama');
    assert.ok(metrics[0].inputCharacters > 0);
    assert.equal(metrics[0].outputCharacters, JSON.stringify(expected).length);
    assert.equal(metrics[0].contextWindow, 8192);
    assert.equal(metrics[0].promptTokens, 310);
    assert.equal(metrics[0].completionTokens, 62);
    assert.equal(metrics[0].totalMs, 2500);
    assert.ok(!JSON.stringify(metrics).includes(env.AGENT_API_KEY));
    assert.ok(!JSON.stringify(metrics).includes('工具'));
});

test('local generation budgets use the compact target memory and keep reflections shorter than final proposals', async () => {
    const seen = [];
    const provider = createAgentProvider({ env, fetchImpl: async (_url, options) => {
        seen.push(JSON.parse(options.body).options.num_predict);
        return jsonResponse(nativeEnvelope());
    } });
    await provider.json('JSON', payload('長'.repeat(5000), 'ga-reflect'));
    await provider.json('JSON', payload('短'.repeat(1000)));
    await provider.json('JSON', payload('長'.repeat(1001)));
    const mixed = payload('短い本文', 'memgpt');
    mixed.memories[1].text = '関連資料'.repeat(2000);
    await provider.json('JSON', mixed);
    await provider.json('JSON', { stage: 'ga-final', target: { text: '互換形式の短い本文' }, memories: [] });
    await provider.json('JSON', { stage: 'direct', target: { memoryId: 'unknown' }, memories: [] });
    assert.deepEqual(seen, [700, 2200, 2200, 1400, 2200, 2200]);
});

test('native endpoint conversion accepts known loopback bases and fails closed for remote or ambiguous configurations', async () => {
    for (const base of ['http://localhost:11434/v1/', 'http://[::1]:11434/v1/chat/completions', 'http://127.0.0.1:11434/api/chat', 'http://127.0.0.1:11434']) {
        let endpoint;
        const provider = createAgentProvider({ env: { ...env, AGENT_MODEL_URL: base }, fetchImpl: async url => { endpoint = url; return jsonResponse(nativeEnvelope()); } });
        assert.equal(provider.enabled, true, base);
        await provider.json('JSON', payload());
        assert.equal(endpoint, `${new URL(base).origin}/api/chat`);
    }
    let calls = 0;
    for (const settings of [
        { ...env, AGENT_MODEL_URL: 'https://model.example.test/private/v1' },
        { ...env, AGENT_MODEL_URL: 'http://localhost.example.test/v1' },
        { ...env, DEPLOYMENT_PROVIDER: 'ecs' },
        { ...env, DEPLOYMENT_PROVIDER: '' },
        { ...env, AGENT_MODEL_URL: 'http://127.0.0.1:11434/arbitrary-proxy/v1' },
        { ...env, AGENT_MODEL_URL: 'http://private-user:private-password@localhost:11434/v1' }
    ]) {
        const provider = createAgentProvider({ env: settings, fetchImpl: async () => { calls++; assert.fail('invalid native configuration must not make a request'); } });
        assert.equal(provider.enabled, false);
        await assert.rejects(provider.json('JSON', payload()), error => error.status === 503 && !error.message.includes('private-password') && !error.message.includes(env.AGENT_API_KEY));
    }
    assert.equal(calls, 0);
});

test('OpenAI-compatible remote defaults and loopback mocks retain their original protocol without a native flag', async () => {
    for (const [settings, endpoint, outputLimit] of [
        [{ ...env, DEPLOYMENT_PROVIDER: 'ecs', AGENT_PROVIDER: '', AGENT_MODEL_URL: 'https://model.example.test/gateway/v1' }, 'https://model.example.test/gateway/v1/chat/completions', 3500],
        [{ ...env, AGENT_PROVIDER: '' }, 'http://127.0.0.1:11434/v1/chat/completions', 1600]
    ]) {
        let observed;
        const provider = createAgentProvider({ env: settings, fetchImpl: async (url, options) => {
            observed = { url, body: JSON.parse(options.body) };
            return jsonResponse({ choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }] });
        } });
        assert.deepEqual(await provider.json('JSON', payload()), { ok: true });
        assert.equal(provider.protocol, 'openai-compatible');
        assert.equal(observed.url, endpoint);
        assert.equal(observed.body.max_tokens, outputLimit);
        assert.equal(observed.body.temperature, 0.2);
        assert.deepEqual(observed.body.response_format, { type: 'json_object' });
        assert.equal(Object.hasOwn(observed.body, 'options'), false);
        assert.equal(Object.hasOwn(observed.body, 'format'), false);
    }
});

test('local preview rejects a remote OpenAI-compatible endpoint without requesting or falling back', async () => {
    let calls = 0;
    const provider = createAgentProvider({ env: { ...env, AGENT_PROVIDER: '', AGENT_MODEL_URL: 'https://external.example/v1' }, fetchImpl: async () => { calls++; assert.fail('local preview must never call a remote provider'); } });
    assert.equal(provider.protocol, 'disabled');
    assert.equal(provider.enabled, false);
    await assert.rejects(provider.json('JSON', payload()), error => error.status === 503);
    assert.equal(calls, 0);
});

test('provider interface names the disabled adapter and local startup discovery preserves explicit settings', async () => {
    const disabled = createAgentProvider({ env: {} });
    assert.equal(disabled.protocol, 'disabled');
    let calls = 0;
    const explicit = { AGENT_MODEL_URL: '', AGENT_MODEL: '', AGENT_API_KEY: '' };
    assert.deepEqual(await resolveLocalPreviewAgentSettings({ env: explicit, fetchImpl: async () => { calls++; assert.fail('explicit disable must not probe'); } }), { selected: false, reason: 'configured-or-disabled' });
    assert.equal(calls, 0);
    const credentials = { AGENT_MODEL_URL: 'https://model.example/v1', AGENT_MODEL: 'existing', AGENT_API_KEY: 'kept-private' };
    await resolveLocalPreviewAgentSettings({ env: credentials, fetchImpl: async () => { calls++; assert.fail('configured credentials must not be changed'); } });
    assert.equal(credentials.AGENT_API_KEY, 'kept-private');
    assert.equal(calls, 0);
});

test('raw local-preview startup discovers one synthetic loopback completion model without inference', async () => {
    const env = {};
    const calls = [];
    const fetchImpl = async (url, options) => {
        calls.push({ url, options });
        if (url.endsWith('/api/tags')) return jsonResponse({ models: [{ name: 'fixture:small' }, { name: 'fixture-embed:latest' }] });
        if (url.endsWith('/api/show')) {
            const name = JSON.parse(options.body).model;
            return jsonResponse({ capabilities: name === 'fixture:small' ? ['completion'] : ['embedding'] });
        }
        assert.fail('startup discovery must not invoke inference');
    };
    const result = await resolveLocalPreviewAgentSettings({ env, fetchImpl });
    assert.deepEqual(result, { selected: true, model: 'fixture:small' });
    assert.deepEqual(env, { DEPLOYMENT_PROVIDER: 'local-preview', AGENT_PROVIDER: 'ollama', AGENT_MODEL_URL: 'http://127.0.0.1:11434/v1', AGENT_MODEL: 'fixture:small', AGENT_API_KEY: '' });
    assert.ok(calls.every(call => call.url.startsWith('http://127.0.0.1:11434/api/')));
});

test('native truncated, incomplete, malformed and provider-error responses never become usable proposals or leak raw details', async () => {
    const bad = [
        [nativeEnvelope({ proposal: 'partial' }, { done_reason: 'length' }), 200],
        [nativeEnvelope({ proposal: 'partial' }, { done: false }), 200],
        [nativeEnvelope(null, { message: { content: `private invalid JSON: ${env.AGENT_API_KEY}` } }), 200],
        [{ error: `private upstream diagnostic: ${env.AGENT_API_KEY}` }, 400]
    ];
    for (const [envelope, status] of bad) {
        const provider = createAgentProvider({ env, fetchImpl: async () => jsonResponse(envelope, status) });
        await assert.rejects(provider.json('JSON', payload()), error => error.status === 502 && !error.message.includes(env.AGENT_API_KEY) && !error.message.includes('private'));
    }
});

test('native metrics include only valid numeric counters and cancellation discards a late native response', async () => {
    const metrics = [];
    const provider = createAgentProvider({ env, fetchImpl: async () => jsonResponse(nativeEnvelope({ ok: true }, { prompt_eval_count: 'fake', eval_count: -1, total_duration: -100, load_duration: { secret: env.AGENT_API_KEY }, prompt_eval_duration: 0, eval_duration: 1500000, unrelated: env.AGENT_API_KEY })) });
    await provider.json('JSON', payload(), { onMetrics: value => metrics.push(value) });
    assert.equal(metrics.length, 1);
    assert.equal(metrics[0].contextWindow, 8192);
    assert.equal(metrics[0].promptEvalMs, 0);
    assert.equal(metrics[0].evalMs, 1.5);
    assert.equal(metrics[0].errorCategory, undefined);
    const controller = new AbortController();
    const cancelled = createAgentProvider({ env, fetchImpl: async () => {
        controller.abort(new Error(`private cancellation: ${env.AGENT_API_KEY}`));
        return jsonResponse(nativeEnvelope());
    } });
    await assert.rejects(cancelled.json('JSON', payload(), { signal: controller.signal, onMetrics: () => assert.fail('cancelled responses must not emit completed metrics') }), error => error.status === 504 && !error.message.includes(env.AGENT_API_KEY));
});

test('mock: native Ollama context overflow returns a safe actionable class without exposing upstream text', async () => {
    const privateDiagnostic = `input length exceeds context length 8192; prompt contains PRIVATE_SYNTHETIC_SENTINEL ${env.AGENT_API_KEY}`;
    const diagnostics = [];
    const provider = createAgentProvider({ env, fetchImpl: async () => jsonResponse({ error: privateDiagnostic }, 500) });
    await assert.rejects(provider.json('JSON', payload('synthetic long input'), { stage: 'ga-reflect', onMetrics: metric => diagnostics.push(metric) }), error => {
        assert.equal(error.category, 'context_overflow');
        assert.match(error.message, /読込上限/);
        assert.ok(!error.message.includes('PRIVATE_SYNTHETIC_SENTINEL'));
        assert.ok(!error.message.includes(env.AGENT_API_KEY));
        return true;
    });
    assert.equal(diagnostics[0].stage, 'ga-reflect');
    assert.equal(diagnostics[0].errorCategory, 'context_overflow');
    assert.ok(diagnostics[0].inputCharacters > 0);
    assert.ok(!JSON.stringify(diagnostics).includes('PRIVATE_SYNTHETIC_SENTINEL'));
});

test('mock: provider per-call timeout is classified and includes only sanitized length diagnostics', async t => {
    const diagnostics = [];
    let timer;
    t.mock.method(AbortSignal, 'timeout', milliseconds => {
        assert.equal(milliseconds, 120000);
        timer = new AbortController();
        return timer.signal;
    });
    const provider = createAgentProvider({ env, fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        setImmediate(() => timer.abort(new DOMException('synthetic timeout', 'TimeoutError')));
    }) });
    await assert.rejects(provider.json('JSON', payload(), { stage: 'memgpt', onMetrics: metric => diagnostics.push(metric) }), error => error.status === 504 && error.category === 'timeout');
    assert.equal(diagnostics[0].stage, 'memgpt');
    assert.equal(diagnostics[0].errorCategory, 'timeout');
    assert.equal(typeof diagnostics[0].inputCharacters, 'number');
    assert.equal(Object.hasOwn(diagnostics[0], 'error'), false);
});

test('native local context budgets reserve output space per independent method stage', async () => {
    let observed;
    const provider = createAgentProvider({ env, fetchImpl: async (_url, options) => {
        observed = JSON.parse(options.body);
        return jsonResponse(nativeEnvelope());
    } });
    const system = '共通の合成指示文。'.repeat(80);
    for (const [stage, outputTokens] of [['direct', 2200], ['memgpt', 1400], ['memgpt-final', 2200], ['ga-reflect', 700], ['ga-reflect-repair', 700], ['ga-final', 2200]]) {
        const budget = provider.inputCharacterBudget(system, stage);
        assert.equal(budget, 8192 - outputTokens - 768 - system.length);
        assert.ok(system.length + budget + outputTokens + 768 <= 8192);
    }
    await provider.json('Synthetic prompt.', payload(), { stage: 'direct', outputTokenLimit: 3500 });
    assert.equal(observed.options.num_predict, 3000, 'truncation recovery must remain bounded');
});
