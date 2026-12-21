import { installTeams } from './teams.js';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { createClient } from '@supabase/supabase-js';
import { randomBytes } from 'node:crypto';
import { resolve, join, sep } from 'node:path';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { z } from 'zod';
import { apply, demoUsers, seed, emptyState, finalizeLedgerVersion } from '../shared/domain.js';
import { installAuth } from './auth.js';
import { assertLedgerProject, createLedgerCatalog, createLedgerV2Api, createLocalLedgerV2Provider, createLocalLedgerPreviewApi, createLocalLedgerPreviewProvider, createMockLedgerV2Provider } from './ledger-catalog.js';
import { installAgentAdvice, installLocalLedgerAgentAdvice } from './agent-advice.js';
import { resolveLocalPreviewAgentSettings } from './agent-provider.js';
import { createDatabaseHealth, databaseFailureCategory, installDatabaseHealthRoutes } from './database-health.js';
const demo = process.env.DEMO_MODE === 'true';
const demoAuthBypass = process.env.DEMO_AUTH_BYPASS === 'true';
const localV2Preview = process.env.ABKP_LOCAL_V2_PREVIEW === 'true';
const localLedgerPreview = process.env.ABKP_LOCAL_LEDGER_PREVIEW === 'true';
if (localV2Preview && localLedgerPreview) throw new Error('Choose one local ledger preview provider');
if (demoAuthBypass && (!demo || process.env.NODE_ENV === 'production')) throw new Error('DEMO_AUTH_BYPASS requires DEMO_MODE=true and is not available in production');
let demoProjectId = 'demo';
let ledgerV2Api = null;
let localLedgerPreviewApi = null;
if (localV2Preview) {
    if (process.env.NODE_ENV !== 'development' || !demo || demoAuthBypass || process.env.ABKP_BIND_HOST !== '127.0.0.1'
        || !process.env.DEMO_PROJECT_ID || !process.env.DEMO_PASSWORD || !process.env.DATA_DIR || !process.env.LEDGER_V2_DATA_DIR || !process.env.LEDGER_V2_PROJECT_MAP) {
        throw new Error('Local v2 preview requires development mode, an explicit password, 127.0.0.1, and explicit state, ledger, project, and mapping configuration');
    }
    if (resolve(process.env.DATA_DIR) === resolve(process.env.LEDGER_V2_DATA_DIR)) throw new Error('Local v2 app state and immutable ledger directories must be separate');
    let mapping;
    try { mapping = JSON.parse(process.env.LEDGER_V2_PROJECT_MAP); }
    catch { throw new Error('LEDGER_V2_PROJECT_MAP must be a JSON array of explicit sourceProjectId/internalProjectId pairs'); }
    if (!Array.isArray(mapping) || !mapping.some(item => item?.internalProjectId === process.env.DEMO_PROJECT_ID)) throw new Error('DEMO_PROJECT_ID must have one explicit source mapping');
    demoProjectId = process.env.DEMO_PROJECT_ID;
    ledgerV2Api = createLedgerV2Api({ provider: createLocalLedgerV2Provider({ directory: process.env.LEDGER_V2_DATA_DIR, sourceToInternalProject: mapping }) });
}
const productionLedgerDirectory = process.env.LEDGER_V2_DATA_DIR;
const productionProjectMapJson = process.env.LEDGER_V2_PROJECT_MAP;
if (!demo && (productionLedgerDirectory || productionProjectMapJson)) {
    if (process.env.NODE_ENV !== 'production' || process.env.DEPLOYMENT_PROVIDER !== 'aws'
        || !productionLedgerDirectory || !productionProjectMapJson) {
        throw new Error('Production v2 ledger requires the AWS production runtime and both explicit data-directory and project-map settings');
    }
    const stateDirectory = resolve(process.env.DATA_DIR || '.data');
    const ledgerDirectory = resolve(productionLedgerDirectory);
    const overlaps = (left, right) => left === right || left.startsWith(`${right}${sep}`) || right.startsWith(`${left}${sep}`);
    if (overlaps(stateDirectory, ledgerDirectory)) throw new Error('Persistent application state and immutable ledger files must be separate');
    let mapping;
    try { mapping = JSON.parse(productionProjectMapJson); }
    catch { throw new Error('Production ledger project mapping must be valid JSON'); }
    ledgerV2Api = createLedgerV2Api({ provider: createLocalLedgerV2Provider({ directory: ledgerDirectory, sourceToInternalProject: mapping }) });
}
if (!demo && process.env.LEDGER_V2_REQUIRED === 'true' && !ledgerV2Api) {
    throw new Error('Production configuration requires the immutable v2 ledger provider');
}
if (localV2Preview) {
    process.env.DEPLOYMENT_PROVIDER = 'local-preview';
    if (process.env.AGENT_PROVIDER && process.env.AGENT_PROVIDER !== 'ollama') throw new Error('Local v2 preview requires the native local Ollama provider');
    await resolveLocalPreviewAgentSettings({ env: process.env });
}
if (localLedgerPreview) {
    if (process.env.NODE_ENV !== 'development' || !demo || demoAuthBypass || process.env.ABKP_BIND_HOST !== '127.0.0.1'
        || !process.env.DEMO_PROJECT_ID || !process.env.DEMO_PASSWORD || !process.env.DATA_DIR
        || !process.env.LEDGER_LOCAL_PREVIEW_CATALOG || !process.env.LEDGER_LOCAL_PREVIEW_SNAPSHOTS_DIR || !process.env.LEDGER_LOCAL_PREVIEW_PROJECT_MAP) {
        throw new Error('Local catalog preview requires development mode, password login, 127.0.0.1, and explicit local state, catalog, snapshots, project, and mapping configuration');
    }
    let mapping;
    try { mapping = JSON.parse(process.env.LEDGER_LOCAL_PREVIEW_PROJECT_MAP); }
    catch { throw new Error('LEDGER_LOCAL_PREVIEW_PROJECT_MAP must be a JSON array of explicit sourceProjectId/internalProjectId pairs'); }
    if (!Array.isArray(mapping) || !mapping.some(item => item?.internalProjectId === process.env.DEMO_PROJECT_ID)) throw new Error('DEMO_PROJECT_ID must have an explicit local source mapping');
    process.env.DEPLOYMENT_PROVIDER = 'local-preview';
    if (process.env.AGENT_PROVIDER && process.env.AGENT_PROVIDER !== 'ollama') throw new Error('Local catalog preview requires the native local Ollama provider');
    await resolveLocalPreviewAgentSettings({ env: process.env });
    const resolvedState = resolve(process.env.DATA_DIR), resolvedSnapshots = resolve(process.env.LEDGER_LOCAL_PREVIEW_SNAPSHOTS_DIR);
    const resolvedCatalog = resolve(process.env.LEDGER_LOCAL_PREVIEW_CATALOG);
    const overlaps = (left, right) => left === right || left.startsWith(`${right}${sep}`) || right.startsWith(`${left}${sep}`);
    if (overlaps(resolvedState, resolvedSnapshots) || overlaps(resolvedState, resolvedCatalog)) throw new Error('Local application state must be separate from immutable ledger files');
    demoProjectId = process.env.DEMO_PROJECT_ID;
    localLedgerPreviewApi = createLocalLedgerPreviewApi({ provider: createLocalLedgerPreviewProvider({
        catalogPath: process.env.LEDGER_LOCAL_PREVIEW_CATALOG,
        snapshotsDirectory: resolvedSnapshots,
        internalProjectId: demoProjectId,
        sourceToInternalProject: mapping
    }) });
}
const demoUser = demoUsers.find(user => user.id === (process.env.DEMO_USER_ID || 'author'));
if (demoAuthBypass && !demoUser) throw new Error(`DEMO_USER_ID is invalid: ${process.env.DEMO_USER_ID}`);
const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!demo && (!url || !key)) throw new Error('Configure Supabase or explicitly set DEMO_MODE=true in .env');
const db = demo ? null : createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
const databaseHealth = createDatabaseHealth({
    db,
    demo,
    onEvent: event => event.type === 'failure'
        ? console.warn('database_health', event)
        : console.info('database_health', event)
});
const app = express(), sessions = new Map();
// In local v2 mode, keep the legacy reader pointed at an empty private path so
// the preview cannot accidentally discover a repository v1 catalog.
const ledgerCatalog = createLedgerCatalog(localV2Preview || localLedgerPreview ? resolve(process.env.DATA_DIR, 'v1-read-only-empty') : undefined);
if (!localV2Preview && process.env.NODE_ENV === 'test' && process.env.LEDGER_V2_MOCK_PROVIDER === 'true') ledgerV2Api = createLedgerV2Api({ provider: createMockLedgerV2Provider({ projectId: process.env.LEDGER_V2_MOCK_PROJECT_ID || 'demo', directiveCount: Number(process.env.LEDGER_V2_MOCK_DIRECTIVE_COUNT) || 2 }) });
app.set('trust proxy', 1);
app.use(helmet({ referrerPolicy: { policy: 'no-referrer' } })); app.use(cors({ origin: demo ? (process.env.CLIENT_ORIGIN || 'http://127.0.0.1:5173').split(',').map(s => s.trim()) : process.env.AUTH_ORIGIN, credentials: true }));
app.use('/api/auth', express.json({ limit: '32kb' })); app.use(express.json({ limit: '8mb' })); app.use('/api', rateLimit({ windowMs: 60000, limit: 180, standardHeaders: 'draft-8', legacyHeaders: false }));
app.get('/api/health', (_, res) => res.json({ ok: true, mode: demo ? 'demo' : 'supabase' }));
installDatabaseHealthRoutes(app, databaseHealth);
app.get('/api/config', (_, res) => res.json({ demo, authMode: demoAuthBypass ? 'local-bypass' : demo ? 'demo' : 'passkey', localAuthBypass: demoAuthBypass, hostingProvider: process.env.DEPLOYMENT_PROVIDER || 'other' }));
if (!demo) installAuth(app, db);
function createSession(session) {
    const token = randomBytes(32).toString('hex');
    sessions.set(token, { ...session, expires: Date.now() + 8 * 3600000 });
    return token;
}
app.post('/api/login', rateLimit({ windowMs: 60000, limit: 15 }), async (req, res, next) => {
    try {
        if (demo) {
            if (demoAuthBypass) return res.status(410).json({ error: 'ローカル認証バイパス中のためログインは不要です。' });
            const user = demoUsers.find(u => u.id === req.body.userId);
            if (!user || req.body.password !== (process.env.DEMO_PASSWORD || 'knowledge-demo')) return res.status(401).json({ error: 'ログイン情報が違います。' });
            return res.json({ token: createSession({ user, project: demoProjectId }) });
        }
        res.sendStatus(410);
    } catch (error) { next(error); }
});
app.post('/api/register', rateLimit({ windowMs: 60000, limit: 10 }), async (req, res, next) => {
    res.status(404).json({ error: '演示モードでは新規登録できません。' });
});
app.use('/api', async (req, res, next) => {
    try {
        const token = (req.headers.authorization || '').replace(/^Bearer /, '');
        const session = demoAuthBypass ? { user: demoUser, project: demoProjectId, expires: Number.POSITIVE_INFINITY } : demo ? sessions.get(token) : req.authSession;
        if (!session || (demo ? session.expires < Date.now() : !session.user_id)) { if (demo) sessions.delete(token); return res.status(401).json({ error: 'ログインしてください。' }); }
        if (demo) { req.demoSession = session; req.actor = session.user; req.project = demoProjectId; req.users = demoUsers; }
        else {
            const { data: member, error: e } = await db.from('memberships').select('project_id,user_id,display_name,role').eq('user_id', session.user_id).eq('project_id', session.project_id).maybeSingle(); if (e) throw e;
            if (!member) return res.status(403).json({ error: 'プロジェクトへの登録がありません。管理者に確認してください。' });
            req.project = member.project_id; req.actor = { id: member.user_id, name: member.display_name, role: member.role };
            const { data: team, error: te } = await db.from('memberships').select('user_id,display_name,role').eq('project_id', req.project); if (te) throw te; req.users = team.map(u => ({ id: u.user_id, name: u.display_name, role: u.role }));
        }
        next();
    } catch (e) { next(e); }
});
const dataDir = resolve(process.env.DATA_DIR || '.data'); const path = join(dataDir, 'state.json'); let queue = Promise.resolve();
if (demo) { await mkdir(dataDir, { recursive: true }); try { await writeFile(path, JSON.stringify({ revision: 0, payload: seed() }), { flag: 'wx' }); } catch (e) { if (e.code !== 'EEXIST') throw e; } }
async function read(project) {
    if (demo) { return JSON.parse(await readFile(path, 'utf8')); }
    const { data, error } = await db.from('project_states').select('revision,payload').eq('project_id', project).single(); if (error) throw error; return data;
}
async function save(project, record) {
    if (demo) { await writeFile(join(dataDir, 'state.tmp'), JSON.stringify(record)); await rename(join(dataDir, 'state.tmp'), path); return; }
    const { data, error } = await db.from('project_states').update(record).eq('project_id', project).eq('revision', record.revision - 1).select('revision'); if (error) throw error; if (!data.length) throw Object.assign(new Error('同時に更新されました。再読み込みしてください。'), { status: 409 });
}
app.post('/api/logout', (req, res) => { sessions.delete((req.headers.authorization || '').replace('Bearer ', '')); res.json({ ok: true }); });
app.get('/api/state', async (req, res, next) => { try { const record = await read(req.project); res.json({ ...record, user: req.actor, users: req.users, mode: demo ? 'demo' : 'supabase' }); } catch (e) { next(e); } });
if (localLedgerPreview) {
    await resolveLocalPreviewAgentSettings({ env: process.env });
    installLocalLedgerAgentAdvice(app, { ledgerApi: localLedgerPreviewApi, resolveWorkspace: async (projectId, workspaceId) => {
        const record = await queue.then(() => read(projectId));
        return (record.payload.ledgerWorkspaces || []).find(item => item.id === workspaceId && item.projectId === projectId) || null;
    } });
}
else installAgentAdvice(app, { read, sourceLedgerApi: ledgerV2Api, resolveSourceWorkspace: ledgerV2Api ? async (projectId, workspaceId) => {
    const record = await queue.then(() => read(projectId));
    return (record.payload.ledgerWorkspaces || []).find(item => item.id === workspaceId && item.projectId === projectId) || null;
} : undefined });
app.get('/api/ledger-versions', async (req, res, next) => {
    try {
        assertLedgerProject(req.project, { demo });
        res.set('Cache-Control', 'private, no-store').json(await ledgerCatalog.list());
    } catch (error) { next(error); }
});
app.get('/api/ledger-versions/:id', async (req, res, next) => {
    try {
        assertLedgerProject(req.project, { demo });
        res.set('Cache-Control', 'private, no-store').json(await ledgerCatalog.get(req.params.id));
    } catch (error) { next(error); }
});
app.get('/api/local-preview/ledger-versions', async (req, res, next) => {
    try {
        if (!localLedgerPreviewApi) throw Object.assign(new Error('ローカル台帳プレビューは有効ではありません。'), { status: 404 });
        const result = await localLedgerPreviewApi.list(req.project, { limit: req.query.limit, cursor: req.query.cursor });
        res.set('Cache-Control', 'private, no-store').json(result);
    } catch (error) { next(error); }
});
app.get('/api/local-preview/ledger-versions/:versionId', async (req, res, next) => {
    try {
        if (!localLedgerPreviewApi) throw Object.assign(new Error('ローカル台帳プレビューは有効ではありません。'), { status: 404 });
        const result = await localLedgerPreviewApi.get(req.project, req.params.versionId, {
            cursor: req.query.cursor, limit: req.query.limit,
            sourceProjectId: req.query.sourceProjectId, classification: req.query.classification
        });
        res.set('Cache-Control', 'private, no-store').json(result);
    } catch (error) { next(error); }
});
const ledgerWorkspaceRequest = z.object({ sourceVersionId: z.string().min(1).max(120), confirm: z.boolean(), idempotencyKey: z.string().min(8).max(128) }).strict();
const localLedgerWorkspaceRequest = ledgerWorkspaceRequest.extend({ sourceProjectId: z.string().min(1).max(120), directiveId: z.string().min(1).max(120) }).strict();
const workspaceCorrectionRequest = z.object({ text: z.string(), scope: z.string(), keywords: z.array(z.string()).optional(), reason: z.string() }).strict();
app.post('/api/local-preview/ledger-workspaces', async (req, res, next) => {
    try {
        if (!localLedgerPreviewApi) throw Object.assign(new Error('ローカル台帳プレビューは有効ではありません。'), { status: 404 });
        const input = localLedgerWorkspaceRequest.parse(req.body);
        const work = queue.then(async () => {
            const record = await read(req.project);
            const result = await localLedgerPreviewApi.createWorkspace({ projectId: req.project, actor: req.actor, state: record.payload, ...input });
            if (result.created) { record.revision++; await save(req.project, record); }
            const { created, ...response } = result;
            return response;
        });
        queue = work.catch(() => { });
        res.set('Cache-Control', 'private, no-store').json(await work);
    } catch (error) { next(error); }
});
app.get('/api/local-preview/ledger-workspaces', async (req, res, next) => {
    try {
        if (!localLedgerPreviewApi) throw Object.assign(new Error('ローカル台帳プレビューは有効ではありません。'), { status: 404 });
        const work = await queue.then(async () => localLedgerPreviewApi.getWorkspace({ projectId: req.project, state: (await read(req.project)).payload,
            sourceVersionId: req.query.sourceVersionId, sourceProjectId: req.query.sourceProjectId, directiveId: req.query.directiveId }));
        res.set('Cache-Control', 'private, no-store').json({ workspace: work });
    } catch (error) { next(error); }
});
app.put('/api/local-preview/ledger-workspaces/:workspaceId/entries/:directiveId', async (req, res, next) => {
    try {
        if (!localLedgerPreviewApi) throw Object.assign(new Error('ローカル台帳プレビューは有効ではありません。'), { status: 404 });
        const correction = workspaceCorrectionRequest.parse(req.body);
        const work = queue.then(async () => {
            const record = await read(req.project);
            const result = await localLedgerPreviewApi.saveWorkspaceCorrection({ projectId: req.project, actor: req.actor, users: req.users, state: record.payload, workspaceId: req.params.workspaceId, directiveId: req.params.directiveId, correction });
            record.revision++; await save(req.project, record);
            return result;
        });
        queue = work.catch(() => { });
        res.set('Cache-Control', 'private, no-store').json(await work);
    } catch (error) { next(error); }
});
app.get('/api/v2/ledger-versions', async (req, res, next) => {
    try {
        if (!ledgerV2Api) return res.set('Cache-Control', 'private, no-store').json({ schemaVersion: 2, latestVersionId: null, versions: [], nextCursor: null });
        const result = await ledgerV2Api.list(req.project, { limit: req.query.limit, cursor: req.query.cursor });
        res.set('Cache-Control', 'private, no-store').json(result);
    } catch (error) { next(error); }
});
app.get('/api/v2/ledger-versions/:versionId', async (req, res, next) => {
    try {
        if (!ledgerV2Api) throw Object.assign(new Error('台帳の版が見つかりません。'), { status: 404 });
        const result = await ledgerV2Api.get(req.project, req.params.versionId, { cursor: req.query.cursor, limit: req.query.limit, sourceProjectId: req.query.sourceProjectId, classification: req.query.classification });
        res.set('Cache-Control', 'private, no-store').json(result);
    } catch (error) { next(error); }
});
app.get('/api/v2/ledger-diffs', async (req, res, next) => {
    try {
        if (!ledgerV2Api) throw Object.assign(new Error('台帳の版が見つかりません。'), { status: 404 });
        const result = await ledgerV2Api.diff(req.project, req.query.fromVersionId, req.query.toVersionId);
        res.set('Cache-Control', 'private, no-store').json(result);
    } catch (error) { next(error); }
});
app.post('/api/v2/ledger-workspaces', async (req, res, next) => {
    try {
        if (!ledgerV2Api) throw Object.assign(new Error('このプロジェクトでは台帳バージョンを利用できません。'), { status: 403 });
        const input = ledgerWorkspaceRequest.parse(req.body);
        const work = queue.then(async () => {
            const record = await read(req.project);
            const result = await ledgerV2Api.createWorkspace({ projectId: req.project, actor: req.actor, state: record.payload, ...input });
            if (result.created) { record.revision++; await save(req.project, record); }
            const { created, ...response } = result;
            return response;
        });
        queue = work.catch(() => { });
        res.set('Cache-Control', 'private, no-store').json(await work);
    } catch (error) { next(error); }
});
app.get('/api/v2/ledger-workspaces', async (req, res, next) => {
    try {
        if (!ledgerV2Api) throw Object.assign(new Error('台帳の版が見つかりません。'), { status: 404 });
        const work = await queue.then(async () => ledgerV2Api.getWorkspace({ projectId: req.project, state: (await read(req.project)).payload, sourceVersionId: req.query.sourceVersionId }));
        res.set('Cache-Control', 'private, no-store').json({ workspace: work });
    } catch (error) { next(error); }
});
app.put('/api/v2/ledger-workspaces/:workspaceId/entries/:directiveId', async (req, res, next) => {
    try {
        if (!ledgerV2Api) throw Object.assign(new Error('作業コピーが見つかりません。'), { status: 404 });
        const correction = workspaceCorrectionRequest.parse(req.body);
        const work = queue.then(async () => {
            const record = await read(req.project);
            const result = await ledgerV2Api.saveWorkspaceCorrection({ projectId: req.project, actor: req.actor, state: record.payload, workspaceId: req.params.workspaceId, directiveId: req.params.directiveId, correction });
            record.revision++; await save(req.project, record);
            return result;
        });
        queue = work.catch(() => { });
        res.set('Cache-Control', 'private, no-store').json(await work);
    } catch (error) { next(error); }
});
app.post('/api/profile/role', async (req, res, next) => {
    try {
        if (demo) return res.status(404).json({ error: 'パスキー接続時のみ変更できます。' });
        const { role } = z.object({ role: z.enum(['designer', 'senior', 'supervisor', 'it']) }).strict().parse(req.body);
        const work = queue.then(async () => {
            const { error } = await db.rpc('auth_change_role', { p_session_hash: req.authSession.token_hash, p_role: role });
            if (error) throw Object.assign(new Error('本人確認をやり直してから役割を変更してください。'), { status: 403 });
        });
        queue = work.catch(() => { }); await work;
        res.json({ ok: true });
    } catch (error) { next(error); }
});
app.post('/api/profile/name', async (req, res, next) => {
    try {
        if (demo) return res.status(404).json({ error: 'パスキー接続時のみ変更できます。' });
        const { name } = z.object({ name: z.string().trim().min(1).max(60) }).strict().parse(req.body);
        const { error } = await db.rpc('auth_change_name', { p_session_hash: req.authSession.token_hash, p_name: name });
        if (error) throw Object.assign(new Error('本人確認をやり直してから表示名を変更してください。'), { status: 403 });
        res.json({ ok: true });
    } catch (error) { next(error); }
});
const file = z.object({ name: z.string().max(180), type: z.string().max(120), size: z.number().max(2 * 1024 * 1024), data: z.string().max(2800000).regex(/^data:[^;]*;base64,[A-Za-z0-9+/=]*$/) });
const schema = z.object({ command: z.enum(['create', 'submit', 'revise', 'decide', 'candidate', 'correct']), revision: z.number().int().nonnegative(), payload: z.object({ id: z.string().max(80).optional(), version: z.number().int().optional(), text: z.string().max(50000).optional(), files: z.array(file).max(2).optional(), consent: z.boolean().optional(), problem: z.string().max(500).optional(), route: z.array(z.object({ type: z.enum(['review', 'final']), label: z.string().max(80), assignees: z.array(z.string().max(80)).max(2) })).max(8).optional(), decision: z.enum(['approve', 'return', 'reject']).optional(), reason: z.string().max(2000).optional(), scope: z.string().max(500).optional(), keywords: z.array(z.string().max(160)).max(80).optional(), importance: z.string().max(10).optional(), priority: z.string().max(5).optional(), category: z.string().max(10).optional() }) });
const directiveImportSchema = z.object({
    command: z.literal('import_directives'),
    revision: z.number().int().nonnegative(),
    payload: z.object({ ledger: z.string(), filename: z.string().max(255).optional(), consent: z.boolean() }).strict()
});
const finalizeLedgerSchema = z.object({
    command: z.literal('finalize_ledger_version'),
    revision: z.number().int().nonnegative(),
    payload: z.object({ versionId: z.string().min(1).max(200).regex(/^[A-Za-z0-9._-]+$/), consent: z.boolean() }).strict()
}).strict();
app.post('/api/commands', async (req, res, next) => {
    try {
        const importing = req.body?.command === 'import_directives';
        const finalizing = req.body?.command === 'finalize_ledger_version';
        const input = (finalizing ? finalizeLedgerSchema : importing ? directiveImportSchema : schema).parse(req.body); const work = queue.then(async () => {
            if (!demo) {
                const { data: team, error } = await db.from('memberships').select('user_id,display_name,role').eq('project_id', req.project);
                if (error) throw error;
                req.users = team.map(member => ({ id: member.user_id, name: member.display_name, role: member.role }));
                const actor = req.users.find(member => member.id === req.actor.id);
                if (!actor) throw Object.assign(new Error('プロジェクトへのアクセス権がありません。'), { status: 403 });
                req.actor = actor;
            }
            const record = await read(req.project);
            if (record.revision !== input.revision) throw Object.assign(new Error('更新があります。再読み込みして操作し直してください。'), { status: 409 });
            let result;
            if (finalizing) {
                assertLedgerProject(req.project, { demo });
                const source = await ledgerCatalog.get(input.payload.versionId);
                result = finalizeLedgerVersion(record.payload, req.actor, req.users, { ...source, consent: input.payload.consent });
            } else result = apply(record.payload, req.actor, req.users, input.command, input.payload);
            if ((!importing && !finalizing) || result.imported > 0) { record.revision++; await save(req.project, record); }
            return importing || finalizing ? result : { id: result };
        }); queue = work.catch(() => { }); res.json(await work);
    } catch (e) { next(e); }
});
installTeams(app, {db,demo,mutate: async (req,fn) => {
 const work=queue.then(async()=>{const record=await read(req.project);const result=fn(record);record.revision++;await save(req.project,record);return result;});queue=work.catch(()=>{});return work;
}});
const clientDir = resolve('dist');
app.use(express.static(clientDir));
app.get(/^(?!\/api(?:\/|$)).*/, (_, res) => res.sendFile(join(clientDir, 'index.html')));
app.use((e, req, res, next) => {
    if (e instanceof z.ZodError) return res.status(400).json({ error: '入力形式またはファイルサイズが正しくありません。' });
    const databaseCategory = databaseFailureCategory(e);
    if (databaseCategory) {
        console.warn('database_request_unavailable', { category: databaseCategory });
        return res.status(503).json({ error: 'データベースを一時的に利用できません。時間をおいて再度お試しください。', code: 'DATABASE_UNAVAILABLE' });
    }
    const status = e.status || 500;
    if (status === 500) console.error('Request failed:', e.message);
    const code = ['SESSION_EXPIRED', 'CSRF_MISMATCH'].includes(e.code) ? e.code : undefined;
    res.status(status).json({ error: status === 500 ? '保存処理に失敗しました。設定を確認してください。' : e.message, ...(code ? { code } : {}) });
});
databaseHealth.start();
app.listen(Number(process.env.PORT) || 3001, process.env.ABKP_BIND_HOST || '0.0.0.0', () => console.log('API ready: http://127.0.0.1:' + (process.env.PORT || 3001)));
