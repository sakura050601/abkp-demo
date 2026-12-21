#!/usr/bin/env node
// Isolated local preview launcher. Run from the project root.
// Only allowlisted model settings are read from .env; business data stays isolated.
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createPortProbe } from 'node:net';
import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { prepareLocalLedgerData } from './local-preview-data.mjs';
import { resolvePreviewModel } from './local-preview-model.mjs';
import { createExistingCatalogLaunchConfig } from './local-preview-launch.mjs';

const help = `
ABKP 本地预览

在项目根目录执行：
  npm ci --include=dev
  npm run preview:local

默认              读取已同步台账；没有版本目录时读取 docs/expert_directives.json。
--ledger 文件     读取指定的完整台账 JSON。
--catalog 目录    读取指定的台账版本目录。
--local-preview-catalog 文件  只读使用 snapshots/.local-preview/catalog.json；须同时指定 --state-dir、--internal-project 和至少一个 --source-map。
--state-dir 目录  --local-preview-catalog 专用的持久应用状态目录，与原本 snapshots 分离。
--internal-project ID  本机预览的内部项目 ID。
--source-map SOURCE=INTERNAL  显式来源到内部项目映射；可重复指定多个来源。
--ollama 模型名   用上述真实台账连接本机 Ollama；先用 ollama list 查看模型名。
--no-ai           仅浏览台账，不读取模型配置或检测 Ollama。
--demo            仅演示：3 条架空知识与固定模型响应；不能与真实文件选项混用。
--port 端口       页面端口，默认 3007。
--help            显示本说明。

例如：
  npm run preview:local -- --ledger "$HOME/Downloads/expert_directives.json"
  npm run preview:ollama -- 你的实际模型名
  npm run preview:local -- --ollama qwen2.5:3b --local-preview-catalog "$HOME/path/snapshots/.local-preview/catalog.json" --state-dir "$HOME/.local/state/abkp-preview" --internal-project local-design --source-map source-a=local-design
  npm run preview:sample

普通 --ledger / --catalog 模式会读取所选台账并创建独立的本地工作副本；--local-preview-catalog 模式直接只读服务已有 catalog，并将应用状态写入 --state-dir。两种模式都会构建前端。
默认读取已有 AGENT 模型设置，否则检测本机 Ollama；点击生成时才调用模型。
仅读取 .env 中的 AGENT_MODEL_URL / AGENT_MODEL / AGENT_API_KEY，不加载其他配置。
只有 --demo 使用固定测试响应。保留现有 .env、项目数据和 Git 状态；构建会更新 dist。
按 Ctrl+C 停止。演示数据位于独立临时目录，退出后会保留并显示位置。
`;

const children = new Set();
let mockServer;
let tempDirectory;
let stopping = false;

export function optionsFrom(argv) {
    const options = { mode: 'local', model: '', noAI: false, port: 3007, sourceMappings: [] };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--help' || argv[i] === '-h') return { help: true };
        if (argv[i] === '--demo') {
            if (options.mode !== 'local' || options.noAI) throw new Error('请选择 --demo、--ollama 模型名或 --no-ai 其中一种。');
            options.mode = 'demo';
        } else if (argv[i] === '--ollama') {
            if (options.mode !== 'local' || options.noAI || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('--ollama 后面需要填写实际安装的模型名，且不能与 --demo 或 --no-ai 混用。');
            options.mode = 'ollama'; options.model = argv[++i];
        } else if (argv[i] === '--no-ai') {
            if (options.mode !== 'local') throw new Error('--no-ai 不能与 --demo 或 --ollama 混用。');
            options.noAI = true;
        } else if (argv[i] === '--ledger' || argv[i] === '--catalog') {
            if (options.ledgerPath || options.catalogDir || options.localPreviewCatalog || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('请选择 --ledger 文件 或 --catalog 目录其中一种，并提供路径。');
            options[argv[i] === '--ledger' ? 'ledgerPath' : 'catalogDir'] = argv[++i];
        } else if (argv[i] === '--local-preview-catalog') {
            if (options.ledgerPath || options.catalogDir || options.localPreviewCatalog || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('请为 --local-preview-catalog 提供唯一的既有 catalog.json 路径。');
            options.localPreviewCatalog = argv[++i];
        } else if (argv[i] === '--state-dir' || argv[i] === '--internal-project' || argv[i] === '--source-map') {
            const value = argv[++i];
            if (!value || value.startsWith('--')) throw new Error(`${argv[i - 1]} 需要一个值。`);
            if (argv[i - 1] === '--state-dir') options.stateDir = value;
            else if (argv[i - 1] === '--internal-project') options.internalProjectId = value;
            else {
                const match = /^([A-Za-z0-9._-]{1,120})=([A-Za-z0-9._-]{1,120})$/.exec(value);
                if (!match || options.sourceMappings.some(([sourceId]) => sourceId === match[1])) throw new Error('--source-map 格式必须是唯一的 SOURCE=INTERNAL。');
                options.sourceMappings.push([match[1], match[2]]);
            }
        } else if (argv[i] === '--port') {
            const value = argv[++i];
            if (!value || !/^\d+$/.test(value) || Number(value) < 1024 || Number(value) > 65535) throw new Error('--port 需要是 1024～65535 的整数。');
            options.port = Number(value);
        } else throw new Error(`无法识别参数：${argv[i]}。使用 --help 查看用法。`);
    }
    if (options.mode === 'demo' && (options.ledgerPath || options.catalogDir)) throw new Error('--demo 仅用于架空示例。真实台账请使用默认模式或 --ollama。');
    if (options.localPreviewCatalog) {
        if (options.mode !== 'ollama' || options.noAI || !options.stateDir || !options.internalProjectId || !options.sourceMappings.length) throw new Error('--local-preview-catalog 需要 --ollama、--state-dir、--internal-project 和至少一个 --source-map。');
        if (options.sourceMappings.some(([, internalId]) => internalId !== options.internalProjectId)) throw new Error('每个 --source-map 的 INTERNAL 必须与 --internal-project 相同。');
    } else if (options.stateDir || options.internalProjectId || options.sourceMappings.length) throw new Error('--state-dir、--internal-project 和 --source-map 仅能与 --local-preview-catalog 一起使用。');
    return options;
}

function previewEnv() {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
        if (/^(SUPABASE_|TEAMS_|SMTP2GO_|EMAIL_CODE_|MAIL_|AGENT_|LEDGER_|ABKP_|AWS_|VITE_|AUTH_|WEBAUTHN_)/.test(key)) delete env[key];
    }
    return {
        ...env,
        NODE_OPTIONS: '', NODE_ENV: 'development', VITE_API_URL: '',
        DEMO_MODE: 'true', DEMO_AUTH_BYPASS: 'false', DEMO_USER_ID: 'author',
        DEMO_PASSWORD: 'knowledge-demo', DEPLOYMENT_PROVIDER: 'local-preview', ABKP_BIND_HOST: '127.0.0.1',
        SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '', SUPABASE_ANON_KEY: '',
        MAIL_FROM: '', SMTP2GO_API_KEY: '', EMAIL_CODE_SECRET: '',
        TEAMS_TENANT_ID: '', TEAMS_CLIENT_ID: '', TEAMS_CLIENT_SECRET: '',
        TEAMS_REDIRECT_URI: '', TEAMS_TOKEN_KEY: '',
        AGENT_MODEL_URL: '', AGENT_MODEL: '', AGENT_API_KEY: '',
        HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '',
        http_proxy: '', https_proxy: '', all_proxy: '',
        NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1',
        NODE_USE_ENV_PROXY: '0'
    };
}

function startChild(command, args, options) {
    const child = spawn(command, args, { ...options, detached: process.platform !== 'win32' });
    children.add(child);
    child.once('exit', () => children.delete(child));
    return child;
}

async function stop(code = 0) {
    if (stopping) return;
    stopping = true;
    for (const child of children) {
        try {
            if (process.platform === 'win32') child.kill('SIGTERM');
            else process.kill(-child.pid, 'SIGTERM');
        } catch {}
    }
    mockServer?.closeAllConnections();
    if (mockServer?.listening) await new Promise(resolveClose => mockServer.close(resolveClose));
    if (tempDirectory) console.log(`\n演示数据保留在：${tempDirectory}`);
    process.exitCode = code;
    // Owned children should exit promptly; the fallback cannot affect other apps.
    const force = setTimeout(() => {
        for (const child of children) {
            try { if (process.platform === 'win32') child.kill('SIGKILL'); else process.kill(-child.pid, 'SIGKILL'); } catch {}
        }
    }, 2000);
    force.unref();
}
process.once('SIGINT', () => { console.log('\n正在停止本地预览…'); void stop(); });
process.once('SIGTERM', () => { void stop(); });

async function assertFreePort(port) {
    const probe = createPortProbe();
    await new Promise((resolveListen, reject) => {
        probe.once('error', () => reject(new Error(`端口 ${port} 已被占用。可换用端口：npm run preview:local -- --port ${port < 65535 ? port + 1 : 3008}`)));
        probe.listen(port, '127.0.0.1', resolveListen);
    });
    await new Promise(resolveClose => probe.close(resolveClose));
}

async function build(root, env) {
    console.log('\n正在构建前端，首次运行可能需要稍等…');
    const child = startChild(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], { cwd: root, env, stdio: 'inherit' });
    await new Promise((resolveBuild, reject) => {
        child.once('error', () => reject(new Error('无法运行 npm。请先确认 Node.js 和 npm 已安装。')));
        child.once('exit', (code, signal) => {
            if (code === 0) resolveBuild();
            else reject(new Error(signal ? '构建已停止。' : '前端构建失败，请查看上面的报错；未启动应用。'));
        });
    });
}

async function prepareSampleData(root) {
    const { emptyState, finalizeLedgerVersion, demoUsers } = await import(pathToFileURL(join(root, 'shared/domain.js')).href);
    const { catalogHashFor } = await import(pathToFileURL(join(root, 'scripts/ledger-sync.mjs')).href);
    const canonicalJson = value => Array.isArray(value) ? `[${value.map(canonicalJson).join(',')}]`
        : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
            : JSON.stringify(value);
    const directory = await mkdtemp(join(tmpdir(), 'abkp-local-preview-'));
    tempDirectory = directory;
    const catalogDir = join(directory, 'catalog');
    await mkdir(join(catalogDir, 'snapshots'), { recursive: true });
    const common = { kind: 'require', scope: '組付け', source: 'ローカル動作確認用の架空資料 A', topics: ['隙間', '確認'] };
    const records = [
        { ...common, id: 'dir-0001', text: '【ローカル確認用】組付け前に隙間を確認する。dir-0002 との食い違いは、対象部品と作業場面を確認するまで保留する。' },
        { ...common, id: 'dir-0002', kind: 'rule', scope: '保守作業', source: 'ローカル動作確認用の架空資料 B', text: '【ローカル確認用】保守作業では工具の操作空間を確認する。組付け時の隙間確認との関係は未照合（dir-0001）。', topics: ['工具', '隙間', '確認'] },
        { ...common, id: 'dir-0003', kind: 'reference', scope: '適用条件の確認', source: 'ローカル動作確認用の架空資料 C', text: '【ローカル確認用】対象部品と作業場面を区別して確認する。必要な寸法値は未確定のため、有識者への確認事項として残す。', topics: ['組付け', '条件', '確認'] }
    ];
    const versions = [];
    let latestLedger;
    for (const date of ['2026-12-08', '2026-12-09']) {
        const latest = date === '2026-12-09';
        const ledger = {
            note: 'これはローカル画面操作を確認するための架空データです。実際の設計判断に使用しません。',
            directives: latest ? records : [{ ...records[0], text: '【ローカル確認用・初版】組付け時に部品間の隙間を確認する。dir-0002 との関係は未照合。' }, records[1]]
        };
        const bytes = Buffer.from(JSON.stringify(ledger, null, 2));
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const sequence = latest ? 2 : 1;
        const serial = String(sequence).padStart(4, '0');
        const id = `ledger_v${serial}_${date}_071700_${sha256.slice(0, 16)}`;
        const version = {
            id, label: `v${serial} · ${date} 07:17:00 JST（取得）`, date,
            filename: `expert_directives_${date}_071700.json`, file: `snapshots/${id}.json`,
            sha256, gitBlobSha: createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'),
            sourceCommit: '0'.repeat(40), directiveCount: ledger.directives.length, bytes: bytes.length,
            sequence, capturedAt: new Date(`${date}T07:17:00+09:00`).toISOString(), dateKind: 'captured',
            sourceFilename: 'expert_directives.json', contentSha256: createHash('sha256').update(canonicalJson(ledger)).digest('hex')
        };
        await writeFile(join(catalogDir, version.file), bytes);
        versions.unshift(version);
        if (latest) latestLedger = ledger;
    }
    const source = { repo: 'local-preview/example', ref: 'synthetic', directory: 'catalog', commitSha: '0'.repeat(40), mode: 'fixed', filename: 'expert_directives.json' };
    const manifest = { schemaVersion: 1, catalogHash: catalogHashFor(source, versions), latestVersionId: versions[0].id, source, versions };
    await writeFile(join(catalogDir, 'index.json'), JSON.stringify(manifest));
    const state = emptyState();
    finalizeLedgerVersion(state, demoUsers[0], demoUsers, { version: versions[0], ledger: latestLedger, consent: true });
    await writeFile(join(directory, 'state.json'), JSON.stringify({ revision: 0, payload: state }));
    return { directory, catalogDir, sourceLabel: '内置架空示例（不是你的源台账）', directiveCount: latestLedger.directives.length, versionCount: versions.length };
}

function sampleTarget(payload) {
    return payload?.memories?.find(memory => memory.memoryId === payload.target?.memoryId) || payload?.target;
}

function sampleAnswer(payload, method) {
    const target = sampleTarget(payload);
    const memoryIds = [...new Set(payload.memories.map(memory => memory.memoryId))].slice(0, 4);
    if (target.directiveId === 'dir-0003') return {
        classification: 'consistent', summary: '【テスト応答】この参考記録では、未確定の条件を確認事項として残す扱いになっています。', proposal: null,
        evidenceIds: memoryIds, uncertainties: ['【テスト応答】必要寸法は原資料で確認します。'], checks: ['【テスト応答】対象部品と作業場面を確認します。']
    };
    const related = target.directiveId === 'dir-0001' ? 'dir-0002' : 'dir-0001';
    const first = method === 'ga'
        ? '組付け時は部品間の隙間、保守時は工具の操作空間を確認する。'
        : target.directiveId === 'dir-0001' ? '組付け前に対象部品の隙間を確認する。' : '保守作業では対象部品と使用する工具の操作空間を確認する。';
    const summary = method === 'ga' ? '作業場面を分け、確認する順序を整理する案です。' : method === 'memgpt' ? '関連記録を追加で読み、適用条件を追記する案です。' : '対象部品と適用条件を追記する案です。';
    return {
        classification: 'scope_difference', summary: `【テスト応答・LLM未使用】${summary}`,
        proposal: { text: `【ローカル確認用】${first}${related} との食い違いは、対象部品と作業場面を有識者に確認するまで保留する。`, scope: method === 'ga' ? '組付け・保守作業の適用条件' : target.scope, keywords: ['隙間', '工具', '確認'], reason: '【テスト応答】適用条件を明示する変更の例です。固定した画面確認用の応答であり、実際のAI判断ではありません。' },
        evidenceIds: memoryIds, uncertainties: ['【テスト応答】具体的な寸法値や対象部品は確定していません。'], checks: ['【テスト応答】有識者に適用する部品と作業場面を確認します。']
    };
}

function sampleResponse(payload) {
    const target = sampleTarget(payload);
    if (!['dir-0001', 'dir-0002', 'dir-0003'].includes(target?.directiveId) || !Array.isArray(payload.memories) || !payload.memories.length || !String(target.text).includes('ローカル確認用')) throw new Error('演示响应只适用于启动脚本创建的架空台账。');
    const ids = payload.memories.map(memory => memory.memoryId).slice(0, 3);
    if (payload.stage === 'ga-reflect') return {
        observations: [{ text: '【テスト応答】組付けと保守作業では確認場面が異なります。対象条件を確認するまで食い違いは保留します。', evidenceIds: ids }],
        questions: ['【テスト応答】同じ部品・同じ作業場面を指すかを確認します。']
    };
    if (payload.stage === 'memgpt') {
        if (payload.remainingReads === 2) {
            const loaded = new Set(payload.memories.map(memory => memory.memoryId));
            const choice = payload.catalog?.find(memory => !loaded.has(memory.memoryId)) || payload.catalog?.find(memory => memory.memoryId !== target.memoryId) || target;
            return { action: 'read_memory', memoryIds: [choice.memoryId] };
        }
        return { action: 'answer', answer: sampleAnswer(payload, 'memgpt') };
    }
    if (payload.stage === 'direct') return sampleAnswer(payload, 'direct');
    if (payload.stage === 'ga-final') return sampleAnswer(payload, 'ga');
    if (payload.stage === 'memgpt-final') return sampleAnswer(payload, 'memgpt');
    throw new Error('不支持的演示调用阶段。');
}

async function startMock() {
    mockServer = createServer(async (req, res) => {
        const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
        if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return send(404, { error: 'Not found' });
        try {
            const chunks = []; let bytes = 0;
            for await (const chunk of req) { bytes += chunk.length; if (bytes > 256 * 1024) throw new Error('演示输入过大。'); chunks.push(chunk); }
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const payload = JSON.parse(body.messages?.find(message => message.role === 'user')?.content || '{}');
            const answer = sampleResponse(payload);
            send(200, { id: `preview-${randomUUID()}`, object: 'chat.completion', model: 'local-ui-fixture (LLM未使用)', choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(answer) }, finish_reason: 'stop' }] });
        } catch (error) { send(400, { error: error.message }); }
    });
    await new Promise((resolveListen, reject) => { mockServer.once('error', reject); mockServer.listen(0, '127.0.0.1', resolveListen); });
    return `http://127.0.0.1:${mockServer.address().port}/v1`;
}

async function startApp(root, env) {
    const child = startChild(process.execPath, ['server/index.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise((resolveReady, reject) => {
        const timer = setTimeout(() => reject(new Error('本地服务启动超时，请查看终端报错。')), 15000);
        const cleanup = () => clearTimeout(timer);
        child.stdout.on('data', bytes => { process.stdout.write(bytes); if (bytes.toString().includes('API ready:')) { cleanup(); resolveReady(); } });
        child.stderr.on('data', bytes => process.stderr.write(bytes));
        child.once('error', () => { cleanup(); reject(new Error('无法启动本地 Node 服务。')); });
        child.once('exit', code => { cleanup(); if (!stopping) { reject(new Error(`本地服务已停止（退出码 ${code}）。`)); void stop(code || 1); } });
    });
}

async function main() {
    const options = optionsFrom(process.argv.slice(2));
    if (options.help) { console.log(help); return; }
    if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('此项目需要 Node.js 22 或更新版本。请先执行 node -v 检查。');
    const root = resolve(process.cwd());
    try {
        for (const file of ['package.json', 'server/index.js', 'shared/domain.js', 'server/agent-advice.js', 'client/src/AgentAdvice.jsx', 'client/src/LedgerVersions.jsx']) await access(join(root, file));
    } catch { throw new Error('请先进入已应用完整补丁的项目根目录，再执行此脚本。目录中应有 package.json 和 server/agent-advice.js。'); }
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    if (pkg.name !== 'design-knowledge-platform' || !pkg.scripts?.build) throw new Error('当前目录不是预期的 ABKP 项目根目录。');
    try { for (const file of ['node_modules/vite/bin/vite.js', 'node_modules/express/package.json', 'node_modules/zod/package.json']) await access(join(root, file)); }
    catch { throw new Error('依赖尚未安装。请先在项目根目录执行 npm ci --include=dev。'); }
    await assertFreePort(options.port);
    const env = previewEnv();
    const modelConfig = options.mode === 'demo' ? null : await resolvePreviewModel({ root, requestedModel: options.model, noAI: options.noAI, port: options.port });
    if (stopping) return;
    console.log(options.mode === 'demo' ? '\n示例模式：3 条架空知识；AI 区域返回固定「テスト応答」，不调用真实 LLM。'
        : `\n完整台账本地预览：${modelConfig.message}`);
    if (modelConfig?.commands.length) for (const command of modelConfig.commands) console.log(`  ${command}`);
    const existingCatalog = options.localPreviewCatalog ? createExistingCatalogLaunchConfig({
        catalogPath: resolve(root, options.localPreviewCatalog), stateDirectory: resolve(root, options.stateDir),
        internalProjectId: options.internalProjectId, sourceMappings: options.sourceMappings.map(([sourceId]) => sourceId),
        modelEnv: modelConfig.env, port: options.port
    }) : null;
    const data = options.mode === 'demo' ? await prepareSampleData(root) : existingCatalog
        ? { directory: existingCatalog.stateDirectory, sourceLabel: 'existing immutable local preview catalog', catalogDir: null, directiveCount: null, versionCount: null }
        : await prepareLocalLedgerData(root, options);
    if (!existingCatalog) tempDirectory = data.directory;
    if (stopping) { if (tempDirectory) console.log(`\n本次预览数据保留在：${tempDirectory}`); return; }
    console.log(`数据来源：${data.sourceLabel}`);
    if (data.directiveCount !== null) console.log(`已完整载入 ${data.directiveCount} 条知识，${data.versionCount} 个来源版本。`);
    else console.log('既有不可变本地 catalog 将由服务端读取，默认版本由 catalog 的 latestVersionId 决定。');
    console.log('预览工作副本位于独立目录。不会连接 AWS、GitHub 或生产数据库。');
    await build(root, env);
    if (stopping) return;
    Object.assign(env, { DATA_DIR: data.directory, ...(data.catalogDir ? { LEDGER_CATALOG_DIR: data.catalogDir, LEDGER_PROJECT_ID: 'demo' } : {}), PORT: String(options.port), CLIENT_ORIGIN: `http://127.0.0.1:${options.port}` });
    if (options.mode === 'demo') { env.AGENT_MODEL_URL = await startMock(); env.AGENT_MODEL = 'local-ui-fixture (LLM未使用)'; }
    else {
        Object.assign(env, modelConfig.env);
        if (modelConfig.source === 'ollama') env.AGENT_PROVIDER = 'ollama';
    }
    if (existingCatalog) Object.assign(env, existingCatalog.env);
    await assertFreePort(options.port);
    await startApp(root, env);
    if (stopping) return;
    console.log(`\n页面已启动：http://127.0.0.1:${options.port}`);
    console.log('登录页保留默认账号「藤井 美咲」和默认密码 knowledge-demo，点击「ログイン」。');
    console.log(data.directiveCount === null
        ? '1. 默认「知識ネットワーク」从既有 catalog 的最新有效版本加载全部知识，顶部可切换版本。'
        : `1. 默认「知識ネットワーク」显示完整的 ${data.directiveCount} 条知识，顶部可切换版本。`);
    console.log('2. 选择两条知识 →「食い違いを比較」；先核对原文，再按需生成 Agent 参考案。');
    console.log(options.mode === 'demo' || modelConfig?.enabled
        ? '3. 点击生成后才运行三种方法；查看差异后，可将一案带入原有修正表单。'
        : `3. 真实 Agent 结果尚不可用：${modelConfig.message}`);
    console.log('图的总览显示关键词，最多绘制 100 个节点；完整知识可通过右侧列表与搜索访问。');
    if (existingCatalog) console.log('服务端默认读取 catalog 指定的最新版本；来源快照保持只读，应用工作状态与快照分离。');
    else {
        console.log('已在本次隔离预览中准备最新版本的工作副本，没有预设批准历史。');
        console.log('来源原本只读；「承認・修正用コピー」可按既有权限修改。版本切换不会替换审批基线。');
    }
    if (existingCatalog) console.log('应用状态保存在显式指定的独立持久目录；不可变 catalog 与 snapshots 保持只读。');
    else console.log(`独立演示数据：${data.directory}`);
    console.log('预览只监听本机 127.0.0.1；按 Ctrl+C 停止。\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    main().catch(error => { if (!stopping) console.error(`\n启动失败：${error.message}`); void stop(1); });
}
