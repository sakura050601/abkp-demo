import test from 'node:test';
import assert from 'node:assert/strict';
import { readPreviewModelSettings, resolvePreviewModel } from '../scripts/local-preview-model.mjs';

const missingEnv = async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
function fixture({ names = [], running = [], info = {}, unavailable = false, psFails = false } = {}) {
    const calls = [];
    const fetchImpl = async (url, options) => {
        calls.push({ url, ...options });
        if (unavailable || (psFails && url.endsWith('/api/ps'))) throw new Error('ECONNREFUSED with internal diagnostics');
        if (url.endsWith('/api/tags')) return { ok: true, json: async () => ({ models: names.map(name => ({ name })) }) };
        if (url.endsWith('/api/ps')) return { ok: true, json: async () => ({ models: running.map(name => ({ name })) }) };
        if (url.endsWith('/api/show')) {
            const model = JSON.parse(options.body).model;
            const value = info[model];
            if (value instanceof Error) throw value;
            return { ok: true, json: async () => value ?? {} };
        }
        throw new Error('Startup must never invoke inference or download a model');
    };
    return { calls, args: { root: '/project', env: {}, readFileImpl: missingEnv, fetchImpl } };
}

test('default preview detects one installed completion model without invoking it or downloading anything', async () => {
    const f = fixture({ names: ['qwen-test:4b', 'nomic-embed-test:latest'], info: { 'qwen-test:4b': { capabilities: ['completion'] }, 'nomic-embed-test:latest': { capabilities: ['embedding'] } } });
    const result = await resolvePreviewModel(f.args);
    assert.equal(result.enabled, true);
    assert.equal(result.model, 'qwen-test:4b');
    assert.equal(result.env.AGENT_MODEL_URL, 'http://127.0.0.1:11434/v1');
    assert.equal(result.env.AGENT_API_KEY, '');
    assert.ok(f.calls.every(call => /^http:\/\/127\.0\.0\.1:11434\/api\/(tags|ps|show)$/.test(call.url)));
    assert.ok(f.calls.every(call => call.redirect === 'error'));
});

test('one already-running local completion model is preferred among several installed models', async () => {
    const f = fixture({ names: ['model-a:small', 'model-b:large'], running: ['model-b:large'], info: { 'model-b:large': { capabilities: ['completion'] } } });
    const result = await resolvePreviewModel(f.args);
    assert.equal(result.model, 'model-b:large');
    assert.equal(f.calls.filter(call => call.url.endsWith('/api/show')).length, 1, 'other models need not be inspected or loaded');
});

test('multiple possible models stay unselected and give exact local commands including the chosen page port', async () => {
    const f = fixture({ names: ['model-a:small', 'model-b:large'], info: { 'model-a:small': { capabilities: ['completion'] }, 'model-b:large': { capabilities: ['completion'] } } });
    const result = await resolvePreviewModel({ ...f.args, port: 3008 });
    assert.equal(result.enabled, false);
    assert.equal(result.status, 'choose-model');
    assert.equal(result.env.AGENT_MODEL, '');
    assert.deepEqual(result.commands, ["npm run preview:ollama -- 'model-a:small' --port 3008", "npm run preview:ollama -- 'model-b:large' --port 3008"]);
});

test('only allowlisted .env values are parsed; shell text is literal and process values take precedence', async () => {
    const settings = await readPreviewModelSettings({
        root: '/project', env: { AGENT_MODEL: 'selected-model', SUPABASE_URL: 'never-copy', NODE_OPTIONS: 'never-copy' },
        readFileImpl: async path => {
            assert.equal(path, '/project/.env');
            return 'AGENT_MODEL_URL="https://models.example/v1"\nAGENT_MODEL="file-model"\nAGENT_API_KEY="literal$(not-executed)"\nSUPABASE_URL=secret\nNODE_OPTIONS=--require=bad\nVITE_API_URL=https://bad\n';
        }
    });
    assert.deepEqual(settings, { AGENT_MODEL_URL: 'https://models.example/v1', AGENT_MODEL: 'selected-model', AGENT_API_KEY: 'literal$(not-executed)' });
});

test('complete existing model configuration wins without probing Ollama or exposing its key in diagnostics', async () => {
    const f = fixture({ unavailable: true });
    const result = await resolvePreviewModel({ ...f.args, env: { AGENT_MODEL_URL: 'https://models.example/v1', AGENT_MODEL: 'company-model', AGENT_API_KEY: 'secret-example-value' } });
    assert.equal(result.enabled, true);
    assert.equal(result.source, 'configured');
    assert.equal(result.env.AGENT_API_KEY, 'secret-example-value');
    assert.equal(f.calls.length, 0);
    assert.ok(!JSON.stringify({ message: result.message, commands: result.commands }).includes('secret-example-value'));
});

test('incomplete or credential-bearing configuration is not silently replaced by a different model', async () => {
    for (const env of [{ AGENT_MODEL: 'only-name' }, { AGENT_MODEL: 'model', AGENT_MODEL_URL: 'https://secret-user:secret-password@models.example/v1' }]) {
        const f = fixture({ names: ['model:latest'], info: { 'model:latest': { capabilities: ['completion'] } } });
        const result = await resolvePreviewModel({ ...f.args, env });
        assert.equal(result.enabled, false);
        assert.equal(f.calls.length, 0);
        assert.ok(!result.message.includes('secret-password'));
    }
});

test('missing Ollama and empty model inventory keep the complete ledger preview available without fake output', async () => {
    for (const config of [{ unavailable: true }, { names: [] }]) {
        const f = fixture(config);
        const result = await resolvePreviewModel(f.args);
        assert.equal(result.enabled, false);
        assert.equal(result.env.AGENT_MODEL, '');
        assert.equal(result.env.AGENT_MODEL_URL, '');
        assert.ok(['ollama-unavailable', 'no-models'].includes(result.status));
        assert.ok(!result.message.includes('ECONNREFUSED'));
    }
});

test('explicit Ollama selection accepts the latest alias and overrides unrelated existing endpoint settings', async () => {
    const f = fixture({ names: ['chosen:latest', 'other:small'], info: { 'chosen:latest': { capabilities: ['completion'] } } });
    const result = await resolvePreviewModel({ ...f.args, requestedModel: 'chosen', env: { AGENT_MODEL_URL: 'https://ignored.example/v1', AGENT_MODEL: 'other', AGENT_API_KEY: 'must-not-go-to-ollama' } });
    assert.equal(result.model, 'chosen:latest');
    assert.equal(result.env.AGENT_API_KEY, '');
    assert.equal(result.source, 'ollama');
});

test('explicit Ollama selection fails clearly for a missing service, missing model or embedding-only model', async () => {
    await assert.rejects(resolvePreviewModel({ ...fixture({ unavailable: true }).args, requestedModel: 'chosen' }), /未检测到本机 Ollama/);
    await assert.rejects(resolvePreviewModel({ ...fixture({ names: ['other:latest'] }).args, requestedModel: 'chosen' }), /没有找到指定/);
    await assert.rejects(resolvePreviewModel({ ...fixture({ names: ['embed:latest'], info: { 'embed:latest': { capabilities: ['embedding'] } } }).args, requestedModel: 'embed' }), /只提供向量嵌入/);
});

test('automatic selection excludes cloud and embedding models and does not guess unknown capabilities', async () => {
    const f = fixture({ names: ['remote-test:cloud', 'embed:latest', 'unknown:latest'], info: { 'remote-test:cloud': { capabilities: ['completion'], remote_host: 'https://remote.example' }, 'embed:latest': { capabilities: ['embedding'] } } });
    const result = await resolvePreviewModel(f.args);
    assert.equal(result.enabled, false);
    assert.equal(result.status, 'unknown-capabilities');
    assert.deepEqual(result.candidates, ['unknown:latest']);
    assert.ok(f.calls.every(call => call.url.startsWith('http://127.0.0.1:11434/')));
});

test('Ollama ps failure does not prevent selection of a single confirmed completion model', async () => {
    const f = fixture({ names: ['model:latest'], psFails: true, info: { 'model:latest': { capabilities: ['completion'] } } });
    assert.equal((await resolvePreviewModel(f.args)).model, 'model:latest');
});

test('--no-ai avoids reading model secrets or probing local services at all', async () => {
    const forbidden = async () => { throw new Error('must not be called'); };
    const result = await resolvePreviewModel({ root: '/project', env: {}, noAI: true, readFileImpl: forbidden, fetchImpl: forbidden });
    assert.equal(result.enabled, false);
    assert.equal(result.status, 'disabled');
});
