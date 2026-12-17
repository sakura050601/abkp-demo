// A server-only JSON adapter. No SDK, agent service, or browser API key is required.
const fail = (message, status = 502) => Object.assign(new Error(message), { status });
const MAX_RESPONSE_BYTES = 160 * 1024;
const STANDARD_LIMITS = Object.freeze({ callTimeoutMs: 40000, runTimeoutMs: 90000, requestTimeoutMs: 95000, executionMode: 'parallel' });
const LOCAL_PREVIEW_LIMITS = Object.freeze({ callTimeoutMs: 120000, runTimeoutMs: 300000, requestTimeoutMs: 305000, executionMode: 'serial' });
const OLLAMA_CONTEXT_WINDOW = 8192;

// Raw `node --env-file` local preview startup shares the preview launcher's
// opt-in discovery policy: only inspect loopback metadata, select exactly one
// confirmed local text model, and never overwrite any existing AGENT setting.
export async function resolveLocalPreviewAgentSettings({ env = process.env, fetchImpl = fetch, timeoutMs = 2500 } = {}) {
    if (['AGENT_MODEL_URL', 'AGENT_MODEL', 'AGENT_API_KEY'].some(key => Object.hasOwn(env, key))) return { selected: false, reason: 'configured-or-disabled' };
    const base = 'http://127.0.0.1:11434';
    const get = async (path, body) => {
        const response = await fetchImpl(`${base}${path}`, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
            ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
        if (!response.ok) throw new Error('metadata unavailable');
        return response.json();
    };
    try {
        const tags = await get('/api/tags');
        const names = [...new Set((Array.isArray(tags?.models) ? tags.models : []).map(item => String(item?.name || item?.model || '').trim()).filter(name => name && name.length <= 200))];
        if (!names.length || names.length > 16) return { selected: false, reason: 'ambiguous' };
        const runningResponse = await get('/api/ps').catch(() => ({ models: [] }));
        const running = [...new Set((Array.isArray(runningResponse?.models) ? runningResponse.models : []).map(item => String(item?.name || item?.model || '').trim()))].filter(name => names.includes(name));
        const inspect = async name => {
            try {
                const info = await get('/api/show', { model: name });
                const cloud = Boolean(info.remote_host || info.remote_model || /(?:^|[-:])cloud(?:$|[-:])/i.test(name));
                const capabilities = Array.isArray(info.capabilities) ? info.capabilities : [];
                return { name, cloud, kind: capabilities.includes('completion') ? 'completion' : capabilities.includes('embedding') ? 'embedding' : 'unknown' };
            } catch { return { name, eligible: false }; }
        };
        const runningDetails = await Promise.all(running.slice(0, 16).map(inspect));
        const runningEligible = runningDetails.filter(item => item.kind === 'completion' && !item.cloud);
        if (running.length <= 16 && runningEligible.length === 1 && !runningDetails.some(item => item.kind === 'unknown' && !item.cloud)) {
            Object.assign(env, { DEPLOYMENT_PROVIDER: 'local-preview', AGENT_PROVIDER: 'ollama', AGENT_MODEL_URL: `${base}/v1`, AGENT_MODEL: runningEligible[0].name, AGENT_API_KEY: '' });
            return { selected: true, model: runningEligible[0].name };
        }
        const details = running.length > 16 ? [] : await Promise.all(names.map(inspect));
        const eligible = details.filter(item => item.kind === 'completion' && !item.cloud);
        if (eligible.length !== 1) return { selected: false, reason: eligible.length ? 'ambiguous' : 'unavailable' };
        Object.assign(env, { DEPLOYMENT_PROVIDER: 'local-preview', AGENT_PROVIDER: 'ollama', AGENT_MODEL_URL: `${base}/v1`, AGENT_MODEL: eligible[0].name, AGENT_API_KEY: '' });
        return { selected: true, model: eligible[0].name };
    } catch { return { selected: false, reason: 'unavailable' }; }
}

function localOutputLimit(payload) {
    if (payload?.stage === 'ga-reflect') return 640;
    const target = Array.isArray(payload?.memories) ? payload.memories.find(memory => memory.memoryId === payload?.target?.memoryId) : null;
    const text = typeof target?.text === 'string' ? target.text : payload?.target?.text;
    return typeof text === 'string' && text.length <= 1000 ? 1600 : 3500;
}

/**
 * @typedef {Object} OllamaMetrics
 * @property {'ollama'} provider
 * @property {number} contextWindow
 * @property {number} outputTokenLimit
 * @property {number} [promptTokens]
 * @property {number} [completionTokens]
 * @property {number} [totalMs]
 * @property {number} [loadMs]
 * @property {number} [promptEvalMs]
 * @property {number} [evalMs]
 */
/** @returns {OllamaMetrics} */
function ollamaMetrics(envelope, outputTokenLimit) {
    const metrics = { provider: 'ollama', contextWindow: OLLAMA_CONTEXT_WINDOW, outputTokenLimit };
    for (const [source, target, divisor] of [
        ['prompt_eval_count', 'promptTokens', 1], ['eval_count', 'completionTokens', 1],
        ['total_duration', 'totalMs', 1000000], ['load_duration', 'loadMs', 1000000],
        ['prompt_eval_duration', 'promptEvalMs', 1000000], ['eval_duration', 'evalMs', 1000000]
    ]) {
        const value = envelope?.[source];
        if (Number.isSafeInteger(value) && value >= 0) metrics[target] = value / divisor;
    }
    return metrics;
}

export function createAgentProvider({ env = process.env, fetchImpl = fetch } = {}) {
    const model = (env.AGENT_MODEL || '').trim();
    const configuredUrl = (env.AGENT_MODEL_URL || '').trim();
    const nativeRequested = env.AGENT_PROVIDER === 'ollama';
    let endpoint, reason = '', localPreview = false, nativeOllama = false;
    if (!model || !configuredUrl) reason = 'AI参考案は未接続です。管理者がモデルの接続先とモデル名を設定すると利用できます。';
    else {
        try {
            const url = new URL(configuredUrl);
            if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
            url.pathname = url.pathname.replace(/\/+$/, '');
            const local = env.DEPLOYMENT_PROVIDER === 'local-preview' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
            if (env.DEPLOYMENT_PROVIDER === 'local-preview' && !local) throw new Error();
            if (nativeRequested) {
                if (!local || !['/', '/v1', '/v1/chat/completions', '/api/chat'].includes(url.pathname)) throw new Error();
                url.pathname = '/api/chat';
                nativeOllama = true;
            } else if (!url.pathname.endsWith('/chat/completions')) url.pathname += '/chat/completions';
            endpoint = url.href;
            localPreview = local;
        } catch { reason = 'AIモデルの接続設定を確認してください。'; }
    }
    const limits = localPreview ? LOCAL_PREVIEW_LIMITS : STANDARD_LIMITS;
    const protocol = !endpoint ? 'disabled' : nativeOllama ? 'ollama-native' : 'openai-compatible';
    return {
        protocol,
        enabled: protocol !== 'disabled',
        model,
        reason,
        limits,
        // Include endpoint in server-side cache identity, never return credentials.
        identity: `${endpoint || ''}|${model}`,
        /** @param {{signal?: AbortSignal, onMetrics?: (metrics: OllamaMetrics) => void}} [options] */
        async json(system, payload, { signal, onMetrics } = {}) {
            if (protocol === 'disabled') throw fail(reason, 503);
            const boundedSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(limits.callTimeoutMs)]) : AbortSignal.timeout(limits.callTimeoutMs);
            const outputTokenLimit = localPreview ? localOutputLimit(payload) : 3500;
            const messages = [{ role: 'system', content: system }, { role: 'user', content: JSON.stringify(payload) }];
            const body = nativeOllama
                ? { model, stream: false, format: 'json', messages, options: { temperature: 0.2, num_ctx: OLLAMA_CONTEXT_WINDOW, num_predict: outputTokenLimit } }
                : { model, temperature: 0.2, max_tokens: outputTokenLimit, stream: false, response_format: { type: 'json_object' }, messages };
            let response;
            try {
                boundedSignal.throwIfAborted();
                response = await fetchImpl(endpoint, {
                    method: 'POST', redirect: 'error', signal: boundedSignal,
                    headers: { 'Content-Type': 'application/json', ...(env.AGENT_API_KEY ? { Authorization: `Bearer ${env.AGENT_API_KEY}` } : {}) },
                    body: JSON.stringify(body)
                });
                boundedSignal.throwIfAborted();
                if (!response.ok) {
                    await response.body?.cancel();
                    throw fail(response.status === 429 ? 'モデルが混雑しています。少し待ってから再実行してください。' : 'モデルから応答を取得できませんでした。接続設定とモデルの対応形式を確認してください。');
                }
                if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
                    await response.body?.cancel();
                    throw fail('モデルの応答が長すぎます。対象を絞って再実行してください。');
                }
                const chunks = []; let bytes = 0;
                for await (const chunk of response.body) {
                    bytes += chunk.byteLength;
                    if (bytes > MAX_RESPONSE_BYTES) throw fail('モデルの応答が長すぎます。対象を絞って再実行してください。');
                    chunks.push(Buffer.from(chunk));
                }
                boundedSignal.throwIfAborted();
                const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                const choice = envelope.choices?.[0];
                if (nativeOllama && typeof onMetrics === 'function') onMetrics(ollamaMetrics(envelope, outputTokenLimit));
                if (nativeOllama ? envelope.done_reason === 'length' || envelope.done !== true : choice?.finish_reason === 'length') throw fail('モデルの回答が途中で終了しました。対象を絞って再実行してください。');
                const content = nativeOllama ? envelope.message?.content : choice?.message?.content;
                if (typeof content !== 'string' || !content.trim()) throw fail('モデルから有効な参考案が返りませんでした。');
                // Only JSON content is accepted, never execute model output or tool names.
                const text = content.trim().replace(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/, '$1');
                return JSON.parse(text);
            } catch (error) {
                if (boundedSignal.aborted || ['AbortError', 'TimeoutError'].includes(error.name)) throw fail('AI参考案の生成が時間内に完了しませんでした。方法を1つ選び、再実行してください。', 504);
                if (error.status) throw error;
                throw fail('モデルの応答を読み取れませんでした。接続先とJSON出力への対応を確認してください。');
            }
        }
    };
}
