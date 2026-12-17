import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

const MODEL_KEYS = ['AGENT_MODEL_URL', 'AGENT_MODEL', 'AGENT_API_KEY'];
const OLLAMA = 'http://127.0.0.1:11434';
const emptyEnv = () => Object.fromEntries(MODEL_KEYS.map(key => [key, '']));
const safeName = value => typeof value === 'string' && value.length <= 200 && value.trim() && !/[\u0000-\u001f\u007f]/.test(value) ? value.trim() : '';
const namesOf = data => [...new Set((Array.isArray(data?.models) ? data.models : []).map(item => safeName(item.name || item.model)).filter(Boolean))];
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const commandFor = (name, port) => `npm run preview:ollama -- ${quote(name)}${port !== 3007 ? ` --port ${port}` : ''}`;
const unavailable = (status, message, candidates = [], port = 3007) => ({ enabled: false, status, source: 'none', env: emptyEnv(), model: '', message, candidates, commands: candidates.slice(0, 8).map(name => commandFor(name, port)) });

// This only parses allowlisted model settings. It neither sources shell code nor
// imports database, auth, cloud, NODE_OPTIONS or VITE settings into the preview.
export async function readPreviewModelSettings({ root, env = process.env, readFileImpl = readFile }) {
    let fileSettings = {};
    try { fileSettings = parseEnv(await readFileImpl(join(root, '.env'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw new Error('无法读取项目 .env 中的模型设置。请检查文件后重试，或使用 --no-ai 只查看台账。'); }
    return Object.fromEntries(MODEL_KEYS.map(key => [key, Object.hasOwn(env, key) ? String(env[key] ?? '') : String(fileSettings[key] ?? '')]));
}

function configuredSettings(settings) {
    const model = settings.AGENT_MODEL.trim(), address = settings.AGENT_MODEL_URL.trim();
    if (!model || !address) return unavailable('incomplete-config', '已有 AGENT 配置不完整：请同时设置 AGENT_MODEL_URL 和 AGENT_MODEL。台账仍可浏览；没有调用或替代模型。');
    try {
        const url = new URL(address);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !safeName(model)) throw new Error();
    } catch { return unavailable('invalid-config', 'AGENT 模型设置无效。请检查模型名和 HTTP(S) 地址；地址中不要包含密钥、用户名、查询参数或片段。'); }
    return { enabled: true, status: 'configured', source: 'configured', env: { ...settings, AGENT_MODEL_URL: address, AGENT_MODEL: model }, model, message: `已读取既有模型配置：${model}。点击生成时才会请求模型；尚未验证生成结果。`, candidates: [], commands: [] };
}

export async function resolvePreviewModel({
    root, env = process.env, readFileImpl = readFile, fetchImpl = fetch,
    requestedModel = '', noAI = false, port = 3007, timeoutMs = 2500
}) {
    if (noAI) return unavailable('disabled', '已按 --no-ai 关闭模型，当前仅浏览台账。');
    if (!requestedModel) {
        let settings;
        try { settings = await readPreviewModelSettings({ root, env, readFileImpl }); }
        catch (error) { return unavailable('config-read-error', error.message); }
        if (MODEL_KEYS.some(key => settings[key].trim())) return configuredSettings(settings);
    }
    async function json(path, body) {
        const response = await fetchImpl(`${OLLAMA}${path}`, {
            redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
            ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
        });
        if (!response.ok) throw new Error('Ollama metadata unavailable');
        return response.json();
    }
    const [tagsResult, runningResult] = await Promise.allSettled([json('/api/tags'), json('/api/ps')]);
    if (tagsResult.status !== 'fulfilled') {
        const message = '未检测到本机 Ollama。请先启动 Ollama，再执行 ollama list 确认模型；也可配置既有 AGENT 模型地址。当前台账仍可浏览，没有生成 AI 参考案。';
        if (requestedModel) throw new Error(message);
        return unavailable('ollama-unavailable', message);
    }
    const installed = namesOf(tagsResult.value);
    const running = runningResult.status === 'fulfilled' ? namesOf(runningResult.value).filter(name => installed.includes(name)) : [];
    const inspection = new Map();
    async function inspect(name) {
        if (!inspection.has(name)) inspection.set(name, (async () => {
            try {
                const info = await json('/api/show', { model: name });
                const cloud = Boolean(info.remote_host || info.remote_model || /(?:^|[-:])cloud(?:$|[-:])/i.test(name));
                const capabilities = Array.isArray(info.capabilities) ? info.capabilities : [];
                return { name, cloud, kind: capabilities.includes('completion') ? 'completion' : capabilities.includes('embedding') ? 'embedding' : 'unknown' };
            } catch { return { name, cloud: /(?:^|[-:])cloud(?:$|[-:])/i.test(name), kind: 'unknown' }; }
        })());
        return inspection.get(name);
    }
    function selected(name, message, explicit = false) {
        return { enabled: true, status: explicit ? 'ollama-selected' : 'ollama-detected', source: 'ollama', model: name, env: { AGENT_MODEL_URL: `${OLLAMA}/v1`, AGENT_MODEL: name, AGENT_API_KEY: '' }, message, candidates: [], commands: [] };
    }
    if (requestedModel) {
        const actual = installed.find(name => name === requestedModel || name === `${requestedModel}:latest`);
        if (!actual) throw new Error('没有找到指定的 Ollama 模型。请用 ollama list 查看实际名称后重试。');
        const modelInfo = await inspect(actual);
        if (modelInfo.kind === 'embedding') throw new Error(`模型 ${actual} 只提供向量嵌入，不能生成修改建议。请指定文本生成模型。`);
        return selected(actual, `已选择 Ollama 模型：${actual}。点击生成时才请求模型；尚未验证生成结果。`, true);
    }
    if (!installed.length) return unavailable('no-models', 'Ollama 正在运行，但尚无已安装模型。请先准备文本生成模型；当前仍可浏览完整台账。');
    // Prefer an already-running local text model, without loading another one.
    const runningInfo = await Promise.all(running.slice(0, 16).map(inspect));
    const ready = runningInfo.filter(item => item.kind === 'completion' && !item.cloud);
    if (running.length <= 16 && ready.length === 1 && !runningInfo.some(item => item.kind === 'unknown' && !item.cloud)) {
        return selected(ready[0].name, `检测到已运行的本机模型：${ready[0].name}。点击生成即可请求真实模型。`);
    }
    const inspected = await Promise.all(installed.slice(0, 16).map(inspect));
    const candidates = inspected.filter(item => item.kind !== 'embedding' && !item.cloud);
    if (installed.length <= 16 && candidates.length === 1 && candidates[0].kind === 'completion') {
        return selected(candidates[0].name, `检测到本机文本生成模型：${candidates[0].name}。点击生成即可请求真实模型，首次加载可能较慢。`);
    }
    const names = candidates.map(item => item.name);
    if (!names.length && installed.length <= 16) return unavailable('no-local-text-model', '未发现可用于本地文本生成的模型：向量嵌入模型不能生成修改案，云端模型不会被自动选用。请明确配置所需模型。');
    if (names.length === 1 && installed.length <= 16) return unavailable('unknown-capabilities', '检测到模型，但无法确认其文本生成能力。请用以下命令明确选择后再运行；不会自动调用未知模型。', names, port);
    return unavailable('choose-model', '检测到多个可能的模型，尚未自动选择。请从下面的实际模型名中选择一个命令重新启动。', names, port);
}
