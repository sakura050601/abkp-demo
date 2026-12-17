import React, { useState, useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { startRegistration, startAuthentication, browserSupportsWebAuthn } from '@simplewebauthn/browser';
import { LayoutDashboard, Plus, Inbox, Layers, Database, ShieldCheck, Search, ArrowRight, ChevronRight, Check, FileText, MessageSquare, PenTool, Image, Upload, LogOut, Menu, X, History, ArrowUp, ArrowDown, RefreshCw, AlertCircle, BookOpen, Download, Lock, CheckCircle2, GitFork } from 'lucide-react';
import DirectiveImport, { DirectiveFields, matchesCard } from './DirectiveImport.jsx';
import LedgerVersions from './LedgerVersions.jsx';
import './style.css';
const API = import.meta.env.VITE_API_URL || '';
const COMPANY_EMAIL_SUFFIX = '@abist.co.jp';
let csrfToken = '';
let sessionExpiresAt = 0;
let sessionUserId = null;
let sessionRequest = null;
function clearSession() { csrfToken = ''; sessionExpiresAt = 0; sessionUserId = null; }
function sessionExpired(message) {
    clearSession(); window.dispatchEvent(new Event('session-expired'));
    return Object.assign(new Error(message), { code: 'SESSION_EXPIRED' });
}
let enrollmentToken = new URLSearchParams(location.hash.slice(1)).get('enroll') || '';
if (enrollmentToken) history.replaceState(null, '', location.pathname + location.search);
const sample = '[01] 藤井：接続部の変更で周辺部品との干渉が心配です。\n[02] 田中：関連図面を洗い出して、組付けと工具の操作空間を確認しましょう。\n[03] 佐藤：単一部品の変更でも組付けに影響します。工具の種類と必要寸法は未確認です。';
const labels = { draft: '草案', review: '確認待ち', returned: '差戻し', rejected: '却下', core: 'コア登録済み' };
const roles = { designer: '初級設計者', senior: '上級設計者', supervisor: '上級管理者', it: 'IT技術者' };
const isApprover = user => ['designer', 'senior', 'supervisor'].includes(user.role);
async function request(path, options = {}, recovered = false) {
    const token = sessionStorage.getItem('demo-token');
    const originalUserId = sessionUserId;
    let response;
    try { response = await fetch(API + '/api' + path, { ...options, signal: options.signal || AbortSignal.timeout(20000), credentials: 'same-origin', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}), ...options.headers } }); }
    catch (error) { throw new Error(error.name === 'TimeoutError' ? '通信がタイムアウトしました。処理結果を確認してから再試行してください。' : 'サーバーに接続できません。接続状況を確認してから再試行してください。'); }
    const type = (response.headers.get('content-type') || '').toLowerCase().split(';')[0].trim();
    if (type !== 'application/json' && !type.endsWith('+json')) {
        const message = response.status >= 500 ? 'サーバーが一時的に利用できません。少し待ってから再試行してください。' : 'サーバーから想定外の応答が届きました。接続先のURLを確認してください。';
        throw new Error(`${message} (HTTP ${response.status})`);
    }
    let data;
    try { data = await response.json(); } catch { throw new Error(`サーバーの応答を読み取れませんでした。再試行してください。 (HTTP ${response.status})`); }
    if (response.status === 403 && data?.code === 'CSRF_MISMATCH' && !recovered) {
        const synced = await session(true);
        if ((synced.userId || null) !== originalUserId) throw sessionExpired('別のタブでアカウントが変更されました。パスキーでログインし直してください。');
        return request(path, options, true);
    }
    if (response.status === 401) throw sessionExpired(data?.error || '認証の有効期限が切れました。もう一度認証してください。');
    if (!response.ok) throw new Error(typeof data?.error === 'string' ? data.error : '通信に失敗しました');
    if (typeof data?.csrfToken === 'string') csrfToken = data.csrfToken;
    if (data?.expiresAt) sessionExpiresAt = Date.parse(data.expiresAt) || 0;
    if (Object.hasOwn(data || {}, 'userId')) sessionUserId = data.userId;
    return data;
}
async function session(force = false) {
    if (!force && csrfToken && sessionExpiresAt > Date.now() + 5000) return { csrfToken, userId: sessionUserId, authenticated: !!sessionUserId };
    if (!sessionRequest) sessionRequest = request('/auth/session').finally(() => { sessionRequest = null; });
    return sessionRequest;
}
async function promptForPasskey(start, optionsJSON, action) {
    try { return await start({ optionsJSON }); }
    catch (error) {
        const interrupted = [error?.name, error?.cause?.name].some(name => name === 'NotAllowedError' || name === 'AbortError');
        if (!interrupted) throw error;
        throw new Error(`パスキーの${action}が完了しませんでした。キャンセルした場合や時間切れの場合は、もう一度お試しください。`, { cause: error });
    }
}
async function passkeyLogin() { await session(); const challenge = await request('/auth/login/options', { method: 'POST', body: '{}' }); const response = await promptForPasskey(startAuthentication, challenge.options, '認証'); const data = await request('/auth/login/verify', { method: 'POST', body: JSON.stringify({ id: challenge.id, response }) }); csrfToken = data.csrfToken; }
async function addPasskey(token, name) { await session(); const challenge = await request('/auth/register/options', { method: 'POST', body: JSON.stringify({ ...(token ? { token } : {}), name }) }); const response = await promptForPasskey(startRegistration, challenge.options, '登録'); const data = await request('/auth/register/verify', { method: 'POST', body: JSON.stringify({ id: challenge.id, response }) }); csrfToken = data.csrfToken; }
const Badge = ({ status }) => <span className={'badge ' + status}>{labels[status] || status}</span>;
function PersonalSettings({ user, logout, busy, refresh, run, config }) {
    const [teams, setTeams] = useState(null);
    useEffect(() => { run(async () => setTeams(await request('/teams/status'))); }, []);
    return <div className="personal-settings">
        <div className="page-heading"><h1>個人設定</h1></div>
        <section className="panel personal-account" aria-label="アカウント情報">
            <span className="avatar">{user.name[0]}</span>
            <div><strong>{user.name}</strong><p>{roles[user.role]}</p></div>
            {!config.localAuthBypass && <button className="secondary" disabled={busy} onClick={logout}><LogOut size={16} />ログアウト</button>}
            {config.localAuthBypass && <span className="badge">ローカル認証バイパス</span>}
        </section>
        {!config.demo && <div className="profile-edit-grid">
            <ProfileNameSettings user={user} run={run} busy={busy} refresh={refresh} />
            <RoleSettings user={user} run={run} busy={busy} refresh={refresh} />
        </div>}
        <h2>接続状況</h2>
        <div className="platform-grid">
            <section className="panel platform-card"><h3>AWS</h3><span className="badge">{config.hostingProvider === 'aws' ? 'AWS 上で稼働中' : 'ホスティング情報なし'}</span></section>
            <section className="panel platform-card"><h3>Teams</h3><span className="badge">{teams?.connected ? `接続済み${teams.account ? `：${teams.account}` : ''}` : teams?.configured ? '未接続' : teams ? '未設定' : '確認中…'}</span></section>
        </div>
    </div>;
}
function App() {
    const [importedDirectiveIds, setImportedDirectiveIds] = useState(null);
    const [approvalTarget, setApprovalTarget] = useState(null);
    const [config, setConfig] = useState(null), [data, setData] = useState(null), [page, setPage] = useState(new URLSearchParams(location.search).has('state') ? 'profile' : 'graph'), [selected, setSelected] = useState(null), [error, setError] = useState(''), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false), [menu, setMenu] = useState(false), [query, setQuery] = useState('');
    async function refresh() { const d = await request('/state'); setData(d); return d; }
    useEffect(() => { sessionStorage.removeItem('app-token'); const expired = () => setData(null); window.addEventListener('session-expired', expired); request('/config').then(async c => { if (c.localAuthBypass) await refresh(); else if (!c.demo) { if (API && new URL(API, location.origin).origin !== location.origin) throw new Error('パスキー認証には同一オリジンのフロントエンドとAPIが必要です。VITE_API_URLを空にしてください。'); sessionStorage.removeItem('demo-token'); const current = await session(); if (current.authenticated) await refresh(); } else if (sessionStorage.getItem('demo-token')) try { await refresh(); } catch { sessionStorage.removeItem('demo-token'); } setConfig(c); }).catch(e => setError(e.message)); return () => window.removeEventListener('session-expired', expired); }, []);
    async function run(fn) { setError(''); setBusy(true); try { return await fn(); } catch (e) { setError(e.message); return null; } finally { setBusy(false); } }
    async function command(command, payload) { return run(async () => { const r = await request('/commands', { method: 'POST', body: JSON.stringify({ command, payload, revision: data.revision }) }); await refresh(); if (command !== 'import_directives') { setNotice('保存しました'); setTimeout(() => setNotice(''), 2500); } return r; }); }
    function navigate(p, directiveIds = null) { setApprovalTarget(null); setPage(p); setSelected(null); setMenu(false); setQuery(''); setError(''); setImportedDirectiveIds(directiveIds); }
    async function logout() { await run(async () => { await request(config.demo ? '/logout' : '/auth/logout', { method: 'POST', body: '{}' }); sessionStorage.removeItem('demo-token'); clearSession(); setData(null); }); }
    if (!config) return <div className="loading"><Layers size={32} /><p>{error || 'ワークスペースを準備しています…'}</p><button onClick={() => location.reload()}>再試行</button></div>;
    if (!data) { const LoginForm = !config.demo && !enrollmentToken ? EmployeeLogin : Login; return <LoginForm config={config} error={error} busy={busy} run={run} login={body => run(async () => { if (config.demo) { const result = await request('/login', { method: 'POST', body: JSON.stringify(body) }); sessionStorage.setItem('demo-token', result.token); } else if (body.token) { await addPasskey(body.token, body.name); enrollmentToken = ''; } else await passkeyLogin(); await refresh(); })} />; }
    const { payload: s, user, users } = data; const card = s.cards.find(c => c.id === selected); const pending = s.cards.filter(c => c.status === 'review'); const mine = isApprover(user) ? pending.filter(c => c.route[c.step]?.assignees.includes(user.id) && !c.votes.includes(user.id)) : [];
    const nav = [['graph', GitFork, '知識ネットワーク'], ['dashboard', LayoutDashboard, 'ホーム'], ['new', Plus, '新規登録'], ['reviews', Inbox, '承認タスク', mine.length], ['cards', Layers, '知識カード'], ['core', Database, 'コアナレッジ'], ['raw', FileText, '原資料ライブラリ'], ['history', History, '操作履歴'], ['settings', ShieldCheck, '管理・セキュリティ']];
    const title = page === 'profile' ? '個人設定' : nav.find(n => n[0] === page)?.[2] || 'ホーム';
    return <div className="shell"><aside className={menu ? 'sidebar open' : 'sidebar'}><a className="brand" onClick={() => navigate('graph')}><span className="brand-icon"><Layers /></span><span>設計ナレッジ</span></a><div className="workspace-tag"><span className="org">設</span><div>設計事業部<small>共有ワークスペース</small></div><ChevronRight size={16} /></div><nav>{nav.map(([id, Icon, label, count]) => <button key={id} className={page === id ? 'active' : ''} onClick={() => navigate(id)}><Icon size={19} /><span>{label}</span>{!!count && <b>{count}</b>}</button>)}</nav><div className="sidebar-bottom"><button className="profile" onClick={() => navigate('profile')}><span className="avatar">{user.name[0]}</span><span>{user.name}<small>{roles[user.role]} · 個人設定</small></span><ChevronRight size={16} /></button></div></aside>{menu && <div className="scrim" onClick={() => setMenu(false)} />}
        <main><header><div className="crumb"><button className="mobile-menu icon-button" onClick={() => setMenu(!menu)} aria-label="メニュー"><Menu /></button><span>設計事業部</span><ChevronRight size={14} /><strong>{title}</strong></div><div className="header-right"><span className="mode-dot" />{config.demo ? 'DEMO' : '接続済み'}<button className="icon-button" onClick={() => run(refresh)} aria-label="再読み込み"><RefreshCw size={16} /></button><button type="button" className="avatar small profile-avatar" aria-label="個人設定を開く" onClick={() => navigate('profile')}>{user.name[0]}</button></div></header><div className="content">{error && <div role="alert" className="alert"><AlertCircle size={18} />{error}<button onClick={() => setError('')} aria-label="閉じる"><X size={16} /></button></div>}{notice && <div role="status" className="toast"><Check size={16} />{notice}</div>}
            {card ? <Detail focusApproval={approvalTarget === card.id} key={card.id} c={card} s={s} users={users} user={user} command={command} busy={busy} back={() => { setSelected(null); setApprovalTarget(null); }} /> :
                page === 'profile' ? <PersonalSettings user={user} logout={logout} busy={busy} refresh={refresh} run={run} config={config} /> : page === 'new' ? <Create users={users} user={user} s={s} command={command} busy={busy} showCards={ids => navigate('cards', ids)} showGraph={ids => navigate('graph', ids)} open={id => { setSelected(id); setPage('cards'); }} /> :
                    page === 'dashboard' ? <Workbench s={s} user={user} users={users} mine={mine} pending={pending} open={setSelected} navigate={navigate} /> :
                        page === 'graph' ? <LedgerVersions request={request} baseline={s.ledgerBaseline} showCards={ids => navigate('cards', ids)} commandError={error} onCorrectionSaved={async id => { try { const refreshed = await refresh(); if (!refreshed.payload.cards.some(card => card.id === id)) { setError('修正を保存しましたが、承認タスクを読み込めませんでした。画面を再読み込みしてください。'); return; } setApprovalTarget(id); setSelected(id); } catch (cause) { setError(cause.message || '承認タスクを読み込めませんでした。画面を再読み込みしてください。'); } }} imports={s.directiveImports || []} raw={s.raw} cards={s.cards} directiveIds={importedDirectiveIds} clearFilter={() => setImportedDirectiveIds(null)} user={user} command={command} busy={busy} open={setSelected} /> :
                        ['cards', 'reviews', 'core'].includes(page) ? <>
                            <div className="page-heading"><div><h1>{title}</h1></div></div>
                            {page === 'cards' && importedDirectiveIds && <div className="hint import-filter"><span>今回の台帳に含まれるカードを表示中</span><button type="button" className="text-button" onClick={() => setImportedDirectiveIds(null)}>絞り込みを解除</button></div>}
                            <label className="search"><Search size={18} /><input placeholder="タイトル・条件・ID・トピックで検索" value={query} onChange={e => setQuery(e.target.value)} /></label>
                            {page === 'core' ? <div className="core-grid">{s.cores.filter(c => matchesCard(c.snapshot, query) || JSON.stringify(c.snapshot).includes(query) || c.id.includes(query)).map(c => <article className="panel core-card" key={c.id}><span className="badge core">承認済み · v{c.approvedVersion}</span><h2>{c.snapshot.title}</h2><p>{c.snapshot.action}</p><div className="tags"><span>{c.snapshot.category}</span><span>{c.snapshot.importance}</span><span>{c.snapshot.priority}</span></div><small>{c.id} · {new Date(c.approvedAt).toLocaleDateString('ja-JP')}</small><details><summary>承認済みの版と根拠</summary><Fields c={c.snapshot} /><p>原資料: {c.snapshot.rawId} (v{c.snapshot.rawRevision})</p><p>承認者: {c.approvers.map(id => users.find(u => u.id === id)?.name || id).join('・')}</p></details><button className="text-button" onClick={() => setSelected(c.cardId)}>現在のカードを見る <ArrowRight size={15} /></button></article>)}{!s.cores.length && <Empty text="承認済みの知識はありません" />}</div> :
                                <section className="panel"><CardList cards={(page === 'reviews' ? pending : s.cards).filter(c => (!importedDirectiveIds || page !== 'cards' || importedDirectiveIds.has(c.id) || importedDirectiveIds.has(c.directive?.id)) && matchesCard(c, query))} open={setSelected} users={users} /></section>}
                        </> :
                            page === 'raw' ? <><div className="page-heading"><div><h1>原資料ライブラリ</h1></div></div>{s.raw.map(r => <section className="panel raw-panel" key={r.id}><div className="section-title"><h2><FileText size={18} /> {r.id}</h2><span className="badge">版 {r.revision} · 案件内</span></div><pre>{r.text || '添付資料を参照'}</pre><Attachments files={r.files} /><button className="text-button" onClick={() => setSelected(s.cards.find(c => c.rawId === r.id)?.id)}>関連するカード <ArrowRight size={15} /></button></section>)}</> :
                                page === 'history' ? <><div className="page-heading"><div><h1>操作履歴</h1></div></div><section className="panel">{s.events.map(e => <div className="event" key={e.id}><span className="event-dot" /><div><b>{e.action}</b><p>{e.actor} · {e.target} {e.detail && ' / ' + e.detail}</p></div><time>{new Date(e.time).toLocaleString('ja-JP')}</time></div>)}</section></> :
                                    <><div className="page-heading"><div><h1>管理・セキュリティ</h1></div></div><div className="settings-grid"><section className="panel"><h2><Database size={21} /> データ接続</h2><dl><dt>保存先</dt><dd>{config.demo ? 'ローカル JSON（演示用）' : 'Supabase PostgreSQL'}</dd><dt>認証</dt><dd>{config.demo ? 'デモアカウント / 8時間セッション' : 'パスキー / メール確認 / 8時間セッション'}</dd><dt>抽出</dt><dd>シミュレーション（モデル未接続）</dd><dt>共有範囲</dt><dd>プロジェクトのメンバーのみ</dd></dl><p className="muted">接続・メンバー変更：Supabase管理画面</p></section><section className="panel"><h2><ShieldCheck size={21} /> 承認ルール</h2><ul className="rule-list"><li>最終入庫は異なる2名の一致</li><li>上級設計者を最低1名含む</li><li>重要度・優先度・主／副の一致</li><li>改訂時は新しい版を再承認</li><li>IT技術者は承認・差戻し・却下不可</li></ul></section></div><section className="panel team"><h2>メンバー</h2>{users.map(u => <div className="member" key={u.id}><span className="avatar">{u.name[0]}</span><b>{u.name}</b><span className="badge">{roles[u.role]}</span></div>)}</section></>}
            {page === 'settings' && !card && !config.demo && <PasskeySettings run={run} busy={busy} />}
        </div></main></div>;
}

function Workbench({ s, user, users, mine, pending, open, navigate }) {
    const [tab, setTab] = useState('todo'), [q, setQ] = useState('');
    const drafts = s.cards.filter(c => c.owner === user.id && ['draft', 'returned'].includes(c.status));
    const tabs = [['todo', '自分のタスク', mine], ['draft', '草案・差戻し', drafts], ['all', 'すべて', s.cards]];
    const rows = tabs.find(t => t[0] === tab)[2].filter(c => matchesCard(c, q));
    return <><div className="page-heading work-heading"><h1>ホーム</h1><button className="primary" onClick={() => navigate('new')}><Plus size={17} />新規登録</button></div>
        <div className="metrics-strip">{[['自分のタスク', mine.length, 'todo'], ['確認待ち', pending.length, 'reviews'], ['知識カード', s.cards.length, 'cards'], ['コア知識', s.cores.length, 'core']].map(([label, n, target]) => <button key={label} onClick={() => target === 'todo' ? setTab('todo') : navigate(target)}><span>{label}</span><strong>{n}</strong></button>)}</div>
        <section className="panel work-list"><div className="work-toolbar"><div className="list-tabs" role="tablist" aria-label="表示対象">{tabs.map(([id, label, items]) => <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? 'selected' : ''} onClick={() => setTab(id)}>{label}<span>{items.length}</span></button>)}</div><label className="search compact-search"><Search size={16} /><input aria-label="カードを検索" placeholder="検索" value={q} onChange={e => setQ(e.target.value)} /></label></div>
            <div className="work-columns"><span>タイトル</span><span>ステータス</span><span>担当者</span><span /></div>
            {rows.length ? rows.map(c => { const step = c.route[c.step]; const assigned = c.status === 'review' ? step?.assignees : [c.owner]; return <button className="work-item" key={c.id} onClick={() => open(c.id)}><div className="work-title"><FileText size={18} /><div><strong>{c.title}</strong><small>{c.id} · v{c.version}</small></div></div><Badge status={c.status} /><span className="work-assignees">{assigned?.map(id => users.find(u => u.id === id)?.name || id).join('・')}</span><span className="row-action">{c.status === 'review' ? '確認' : '開く'}<ChevronRight size={14} /></span></button> }) : <div className="task-empty"><CheckCircle2 size={25} /><span>{tab === 'todo' && !q ? '未処理のタスクはありません' : '該当する項目はありません'}</span>{tab === 'todo' && !q && <button className="text-button" onClick={() => setTab('all')}>すべて表示 <ArrowRight size={14} /></button>}</div>}
        </section></>;
}

function EmployeeLogin({ error, busy, login, run }) {
    const [stage, setStage] = useState('login'), [emailName, setEmailName] = useState(''), [email, setEmail] = useState(''), [nickname, setNickname] = useState(''), [code, setCode] = useState(''), [verification, setVerification] = useState(null), [token, setToken] = useState(''), [cooldown, setCooldown] = useState(0);
    const supported = window.isSecureContext && browserSupportsWebAuthn();
    useEffect(() => { const expired = () => { setToken(''); setCode(''); setVerification(null); setStage(current => current === 'login' ? 'login' : 'email'); }; window.addEventListener('session-expired', expired); return () => window.removeEventListener('session-expired', expired); }, []);
    useEffect(() => { if (!cooldown) return; const timer = setTimeout(() => setCooldown(value => Math.max(0, value - 1)), 1000); return () => clearTimeout(timer); }, [cooldown]);
    async function sendCode() { await session(); const response = await request('/auth/signup/request', { method: 'POST', body: JSON.stringify({ email: emailName.trim() + COMPANY_EMAIL_SUFFIX, nickname }) }); setVerification(response); setEmail(response.email); setCode(''); setCooldown(60); setStage('code'); }
    function changeEmailName(value) { const trimmed = value.trim(); setEmailName(trimmed.toLowerCase().endsWith(COMPANY_EMAIL_SUFFIX) ? trimmed.slice(0, -COMPANY_EMAIL_SUFFIX.length) : trimmed); }
    async function submit(event) {
        event.preventDefault();
        if (stage === 'login') return login({});
        if (stage === 'passkey') return login({ token, name: 'メインキー' });
        return run(async () => {
            if (stage === 'email') return sendCode();
            const response = await request('/auth/signup/verify', { method: 'POST', body: JSON.stringify({ id: verification.id, code }) });
            setToken(response.token); setCode(''); setStage('passkey');
        });
    }
    return <div className="login"><section className="login-form">
        <span className="badge">{stage === 'login' ? 'ログイン' : stage === 'email' ? '新規登録' : stage === 'code' ? 'メール確認' : 'パスキー登録'}</span>
        <div className="login-brand"><Layers size={25} /><h2>設計ナレッジ</h2></div>
        <form onSubmit={submit}>
            {stage === 'email' && <><label htmlFor="company-email-name">会社メールアドレス</label><div className="company-email-field"><input id="company-email-name" type="text" required maxLength={254} placeholder="1225131 / luo.ying" autoComplete="username" autoCapitalize="none" spellCheck={false} pattern="[^@\s]+" aria-describedby="company-email-domain" value={emailName} onChange={event => changeEmailName(event.target.value)} /><span id="company-email-domain">{COMPANY_EMAIL_SUFFIX}</span></div><label>表示名<input required maxLength={60} autoComplete="nickname" value={nickname} onChange={event => setNickname(event.target.value)} /></label></>}
            {stage === 'code' && <><p className="verified-email">{email}</p><label>確認コード<input required inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{8}" minLength={8} maxLength={8} value={code} onChange={event => setCode(event.target.value.replace(/\D/g, ''))} /></label></>}
            {stage === 'passkey' && <p className="verified-email"><CheckCircle2 size={17} />{email}</p>}
            {!supported && <p className="alert" role="alert">このブラウザーではパスキーを利用できません。Safari または Chrome で開いてください。</p>}
            {error && <div className="alert" role="alert">{error}</div>}
            <button className="primary" disabled={busy || !supported}><Lock size={18} />{busy ? '確認中…' : stage === 'login' ? 'パスキーでログイン' : stage === 'email' ? '確認コードを送信' : stage === 'code' ? 'メールアドレスを確認' : 'パスキーを登録'}</button>
        </form>
        {stage === 'code' && <button className="text-button" disabled={busy || cooldown > 0} onClick={() => run(sendCode)}><RefreshCw size={15} />{cooldown > 0 ? `再送まで ${cooldown}秒` : 'コードを再送'}</button>}
        <button className="text-button" disabled={busy} onClick={() => { setToken(''); setVerification(null); setCode(''); setStage(stage === 'login' ? 'email' : 'login'); }}>{stage === 'login' ? '会社メールで新規登録' : 'ログインに戻る'}</button>
    </section></div>;
}
function ProfileNameSettings({ user, run, busy, refresh }) {
    const [name, setName] = useState(user.name);
    useEffect(() => setName(user.name), [user.name]);
    return <section className="panel"><h2>表示名</h2><form className="passkey-add" onSubmit={event => { event.preventDefault(); run(async () => { await passkeyLogin(); await request('/profile/name', { method: 'POST', body: JSON.stringify({ name }) }); await refresh(); }); }}>
        <label>表示名<input required maxLength={60} value={name} onChange={event => setName(event.target.value)} /></label>
        <button className="primary" disabled={busy || name.trim() === user.name}><Check size={16} />表示名を保存</button>
    </form></section>;
}
function RoleSettings({ user, run, busy, refresh }) {
    const [role, setRole] = useState(user.role);
    useEffect(() => setRole(user.role), [user.role]);
    return <section className="panel"><h2>自分の役割</h2><form className="passkey-add" onSubmit={event => { event.preventDefault(); run(async () => { await passkeyLogin(); await request('/profile/role', { method: 'POST', body: JSON.stringify({ role }) }); await refresh(); }); }}><label>役割<select aria-label="役割" value={role} onChange={event => setRole(event.target.value)}><option value="designer">初級設計者</option><option value="senior">上級設計者</option><option value="supervisor">上級管理者</option><option value="it">IT技術者（承認不可）</option></select></label><button className="primary" disabled={busy || role === user.role}><ShieldCheck size={16} />本人確認して変更</button></form></section>;
}
function Login({ config, error, busy, login }) {
    const [id, setId] = useState('author'), [password, setPassword] = useState('knowledge-demo'), [token, setToken] = useState(enrollmentToken), [enrolling, setEnrolling] = useState(!!enrollmentToken), [name, setName] = useState('メインキー');
    const supported = config.demo || (window.isSecureContext && browserSupportsWebAuthn());
    return <div className="login"><section className="login-form"><span className="badge">{config.demo ? 'DEMO' : enrolling ? '招待・アカウント復旧' : 'ログイン'}</span><div className="login-brand"><Layers size={25} /><h2>設計ナレッジ</h2></div><form onSubmit={event => { event.preventDefault(); login(config.demo ? { userId: id, password } : enrolling ? { token, name } : {}); }}>{config.demo ? <><label>デモアカウント<select value={id} onChange={event => setId(event.target.value)}><option value="author">藤井 美咲 · 投稿者</option><option value="reviewer">田中 健一 · 初級設計者</option><option value="senior">佐藤 直樹 · 上級設計者</option><option value="manager">山本 葵 · 上級管理者</option><option value="it">伊藤 遥 · IT技術者</option></select></label><label>パスワード<input type="password" required value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" /></label></> : enrolling && <><label>招待・復旧コード<input type="password" required autoComplete="off" value={token} pattern="[A-Za-z0-9_-]{43}" onChange={event => setToken(event.target.value.trim())} /></label><label>キーの名前<input required maxLength={60} value={name} onChange={event => setName(event.target.value)} /></label></>}{!supported && <p role="alert" className="alert">このブラウザーではパスキーを利用できません。HTTPS対応のブラウザーで開いてください。</p>}{error && <div className="alert" role="alert">{error}</div>}<button className="primary" disabled={busy || !supported}><Lock size={18} />{busy ? '本人確認中…' : config.demo ? 'ログイン' : enrolling ? 'パスキーを登録' : 'パスキーでログイン'}</button></form>{!config.demo && <button type="button" className="text-button" disabled={busy} onClick={() => setEnrolling(!enrolling)}>{enrolling ? 'ログインに戻る' : '招待・復旧コードを入力'}</button>}</section></div>;
}
function PasskeySettings({ run, busy }) {
    const [keys, setKeys] = useState(null), [name, setName] = useState('予備キー'), [message, setMessage] = useState('');
    async function load() { const data = await request('/auth/passkeys'); setKeys(data.passkeys); }
    useEffect(() => { run(load); }, []);
    return <section className="panel passkey-settings"><div className="section-title"><h2><Lock size={20} />パスキー</h2><button className="secondary" disabled={busy} onClick={() => run(async () => { await passkeyLogin(); setMessage('本人確認が完了しました'); await load(); })}><ShieldCheck size={16} />本人確認</button></div>{message && <p role="status">{message}</p>}{keys?.length === 1 && <p className="muted">予備のパスキーが未登録です。</p>}{keys === null ? <p>読み込み中…</p> : keys.map(key => <div className="passkey-row" key={key.id}><div><b>{key.name}</b><small>{new Date(key.created_at).toLocaleDateString('ja-JP')}</small></div><button className="icon-button" title="パスキーを削除" aria-label={`${key.name}を削除`} disabled={busy || keys.length <= 1} onClick={() => { if (window.confirm(`${key.name}を削除し、ほかのセッションを終了しますか？`)) run(async () => { await request('/auth/passkeys/remove', { method: 'POST', body: JSON.stringify({ id: key.id }) }); await load(); setMessage('パスキーを削除しました'); }); }}><X size={18} /></button></div>)}<form className="passkey-add" onSubmit={event => { event.preventDefault(); run(async () => { await addPasskey(null, name); await load(); setMessage('パスキーを追加しました'); }); }}><label>キーの名前<input required maxLength={60} value={name} onChange={event => setName(event.target.value)} /></label><button className="primary" disabled={busy || !keys || keys.length >= 10}><Plus size={16} />予備キーを追加</button></form></section>;
}
function Empty({ text }) { return <div className="empty"><BookOpen size={30} /><p>{text || '該当する項目はありません'}</p></div>; }
function CardList({ cards, open, users }) { return cards.length ? <div className="card-list">{cards.map(c => <button className="card-row" key={c.id} onClick={() => open(c.id)}><span className="document-icon"><FileText size={21} /></span><div><div className="card-meta">{c.id} <span>· v{c.version}</span></div><h3>{c.title}</h3><small>{users.find(u => u.id === c.owner)?.name} · 案件内</small></div><Badge status={c.status} /><ChevronRight size={17} /></button>)}</div> : <Empty />; }
function Attachments({ files = [] }) { return <div className="attachments">{files.map((f, i) => <button key={i} className="secondary" onClick={() => { const bytes = atob(f.data.split(',')[1]); const blob = new Blob([Uint8Array.from(bytes, c => c.charCodeAt(0))], { type: 'application/octet-stream' }); const u = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = u; a.download = f.name; a.click(); setTimeout(() => URL.revokeObjectURL(u), 1000); }}><Download size={15} />{f.name}</button>)}</div>; }
function Create({ showCards, showGraph, ...props }) {
    const [importOpen, setImportOpen] = useState(false);
    return <>
        <div hidden={importOpen}>
            <CreateMaterial {...props} openLedger={() => setImportOpen(true)} />
        </div>
        {importOpen && <>
            <div className="page-heading"><h1>新規登録</h1></div>
            <DirectiveImport command={props.command} busy={props.busy} showCards={showCards} showGraph={showGraph} back={() => setImportOpen(false)} />
        </>}
    </>;
}
function CreateMaterial({ users, user, s, command, busy, open, openLedger }) {
    const [step, setStep] = useState(1), [text, setText] = useState(''), [files, setFiles] = useState([]), [consent, setConsent] = useState(false), [err, setErr] = useState(''), [id, setId] = useState(null), [problem, setProblem] = useState('変更の影響範囲'), [checked, setChecked] = useState(false); const c = s.cards.find(c => c.id === id); const writable = users.filter(u => isApprover(u)); const [route, setRoute] = useState([{ type: 'review', label: '内容・範囲', assignees: [isApprover(user) ? user.id : users.find(isApprover)?.id || ""] }, { type: 'review', label: 'カード確認', assignees: [isApprover(user) ? user.id : users.find(isApprover)?.id || ""] }, { type: 'final', label: '最終入庫', assignees: [writable.find(u => u.id !== user.id && u.role !== 'senior')?.id || user.id, users.find(u => u.role === 'senior')?.id || ''] }]);
    async function addFiles(e) { const picked = [...e.target.files]; if (files.length + picked.length > 2 || picked.some(f => f.size > 2 * 1024 * 1024)) { setErr('ファイルは最大2件、各2MBまでです。'); return; } const result = await Promise.all(picked.map(f => new Promise(resolve => { const reader = new FileReader(); reader.onload = () => resolve({ name: f.name, type: f.type, size: f.size, data: reader.result }); reader.readAsDataURL(f); }))); setFiles([...files, ...result]); setErr(''); }
    return <>
        <div className="page-heading"><h1>新規登録</h1><span className="badge">{step} / 3</span></div>
        <div className="wizard-steps">{['資料の追加', '抽出結果の確認', '承認経路の設定'].map((t, i) => <div className={step >= i + 1 ? 'current' : ''} key={t}><span>{step > i + 1 ? <Check size={15} /> : i + 1}</span>{t}</div>)}</div>
        {step === 1 ? <section className="panel create-panel">
            <div className="ledger-entry"><div><b>知識台帳をお持ちですか？</b><small className="muted">台帳の指示をまとめて草案にできます。現在は JSON に対応しています。</small></div><button type="button" className="secondary" disabled={busy} onClick={openLedger}><Upload size={16} />台帳を取り込む</button></div>
            <div className="section-title"><label htmlFor="source-text">テキスト</label><button className="text-button" onClick={() => setText(sample)}>サンプル <ArrowRight size={14} /></button></div>
            <textarea id="source-text" rows={6} value={text} onChange={e => setText(e.target.value)} placeholder="Teamsなどの会話や資料本文を貼り付けてください。" />
            <label className="dropzone"><Upload size={22} /><b>ファイルを追加</b><small>2件まで · 各2MB · 画像解析なし</small><input id="files" type="file" multiple onChange={addFiles} /></label>
            {files.map((f, i) => <div className="file-pill" key={i}><FileText size={15} />{f.name}<button aria-label="削除" onClick={() => setFiles(files.filter((_, j) => i !== j))}><X size={14} /></button></div>)}
            <label className="checkbox"><input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} />案件内の保存・共有が許可された資料です。</label>
            {err && <p className="alert">{err}</p>}
            <div className="form-bottom"><span className="muted"><ShieldCheck size={16} />共有範囲：案件内</span><button className="primary" disabled={busy || !consent || (!text.trim() && !files.length)} onClick={async () => { const r = await command('create', { text, files, consent }); if (r) { setId(r.id); setStep(2); } }}>デモ抽出を開始 <ArrowRight size={17} /></button></div>
        </section> : step === 2 && c ? <section className="panel create-panel"><div className="section-title"><h2>抽出候補を確認する</h2><span className="badge">シミュレーション</span></div><div className="hint">サンプルのみ抽出可能（デモ）</div><Fields c={c} /><fieldset><legend>不確実な項目：課題</legend>{['変更の影響範囲', '図面の更新管理', 'hold'].map(v => <label className={'candidate ' + (problem === v ? 'chosen' : '')} key={v}><input type="radio" name="problem" checked={problem === v} onChange={() => setProblem(v)} />{v === 'hold' ? 'どちらでもない・保留' : v}</label>)}</fieldset><label className="checkbox"><input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)} />原資料と照合済み</label><div className="form-bottom"><button className="secondary" onClick={async () => { const r = await command('candidate', { id: c.id, version: c.version, problem }); if (r) open(c.id); }}>草案を保存</button><button className="primary" disabled={!checked || problem === 'hold' || !c.resolved} onClick={() => setStep(3)}>次へ <ArrowRight size={17} /></button></div></section> : <section className="panel create-panel"><h2>今回の承認経路</h2><p className="muted">最終承認：シニアを含む2名</p><RouteEditor route={route} setRoute={setRoute} users={writable} /><div className="form-bottom"><button className="secondary" onClick={() => setStep(2)}>前へ</button><button className="primary" disabled={busy} onClick={async () => { const r = await command('submit', { id: c.id, version: c.version, problem, route }); if (r) open(c.id); }}>申請 <ArrowRight size={17} /></button></div></section>}
    </>;
}
function RouteEditor({ route, setRoute, users }) { function change(i, j, v) { setRoute(route.map((r, k) => k === i ? { ...r, assignees: r.assignees.map((id, l) => l === j ? v : id) } : r)); } return <div className="route-editor">{route.map((r, i) => <div className="route-row" key={i}><span className="number">{i + 1}</span><div><b>{r.label}</b><div className="route-selects">{r.assignees.map((id, j) => <select aria-label={`${r.label} 担当者 ${j + 1}`} key={j} value={id} onChange={e => change(i, j, e.target.value)}><option value="">選択してください</option>{users.map(u => <option key={u.id} value={u.id}>{u.name} · {roles[u.role]}</option>)}</select>)}</div>{r.type === 'final' && <small>2名の一致が必要です</small>}</div>{r.type !== 'final' && <div className="reorder"><button className="icon-button" aria-label="上へ" disabled={!i} onClick={() => { const next = [...route];[next[i - 1], next[i]] = [next[i], next[i - 1]]; setRoute(next); }}><ArrowUp size={15} /></button><button className="icon-button" aria-label="下へ" disabled={i === route.length - 2} onClick={() => { const next = [...route];[next[i + 1], next[i]] = [next[i], next[i + 1]]; setRoute(next); }}><ArrowDown size={15} /></button>{route.length > 3 && <button className="icon-button" aria-label="工程削除" onClick={() => setRoute(route.filter((_, j) => j !== i))}><X size={15} /></button>}</div>}</div>)}<button className="text-button" disabled={route.length >= 8} onClick={() => setRoute([...route.slice(0, -1), { type: 'review', label: '追加確認', assignees: [users[0].id] }, route.at(-1)])}><Plus size={16} />確認工程を追加</button></div>; }
function Fields({ c, batch }) {
    if (c.directive) return <><DirectiveFields directive={c.directive} batch={batch} />{c.limits && <dl className="fields"><dt>追加資料・確認結果</dt><dd>{c.limits}</dd></dl>}</>;
    return <dl className="fields">{[['使える条件', c.conditions], ['判断・対処', c.action], ['判断理由', c.rationale], ['根拠', c.evidence], ['適用限界・未確認', c.limits]].map(([k, v]) => <React.Fragment key={k}><dt>{k}</dt><dd>{v}</dd></React.Fragment>)}</dl>;
}
function Detail({ c, s, users, user, command, busy, back, focusApproval = false }) {
    const approvalSection = useRef(null);
    useEffect(() => { if (focusApproval && c.status === "draft") { approvalSection.current?.scrollIntoView({ block: "start" }); approvalSection.current?.focus({ preventScroll: true }); } }, [focusApproval, c.id, c.status]);
    const [reason, setReason] = useState(''), [supplement, setSupplement] = useState('');
    const [importance, setImportance] = useState(c.importance), [priority, setPriority] = useState(c.priority), [category, setCategory] = useState(c.category);
    const reviewer = users.find(member => member.id === c.owner && isApprover(member))?.id || users.find(isApprover)?.id || '';
    const [route, setRoute] = useState(c.route.length ? c.route : [
        { type: 'review', label: '内容・範囲', assignees: [reviewer] },
        { type: 'review', label: 'カード確認', assignees: [reviewer] },
        { type: 'final', label: '最終入庫', assignees: [users.find(u => u.role === 'designer' && u.id !== c.owner)?.id || c.owner, users.find(u => u.role === 'senior')?.id || ''] }
    ]);
    const r = s.raw.find(r => r.id === c.rawId), step = c.route[c.step];
    const batch = c.directive && s.directiveImports?.find(item => item.id === r.source?.batchId);
    const can = isApprover(user) && c.status === 'review' && step?.assignees.includes(user.id) && !c.votes.includes(user.id);
    useEffect(() => { setImportance(c.importance); setPriority(c.priority); setCategory(c.category); }, [c.importance, c.priority, c.category]);
    return <>
        <button className="text-button back" onClick={back}>← 一覧に戻る</button>
        <div className="page-heading"><div><h1 className="detail-title">{c.title}</h1></div><Badge status={c.status} /></div>
        <div className="review-grid">
            <section className="panel"><div className="section-title"><h2>知識カード</h2><span className="badge">{c.directive ? '台帳取込' : `${c.claim === 'unverified' ? '未確認' : '確認候補'} · デモ抽出`}</span></div><Fields c={c} batch={batch} /><div className="tags"><span>{c.problem}</span><span>案件内</span><span>v{c.version}</span></div></section>
            <section className="panel source-panel"><div className="section-title"><h2><MessageSquare size={18} /> 元の資料</h2><small>{r.id}</small></div><pre>{r.text || '添付資料を参照してください。'}</pre><Attachments files={r.files} /></section>
        </div>
        {c.route.length > 0 && <section className="panel"><div className="section-title"><h2>承認フロー</h2><small>最終承認 {c.votes.length} / 2</small></div><div className="approval-track">{c.route.map((r, i) => <div className={i < c.step || c.status === 'core' ? 'done' : i === c.step ? 'now' : ''} key={i}><span className="number">{i < c.step || c.status === 'core' ? <Check size={15} /> : i + 1}</span><b>{r.label}</b><small>{r.assignees.map(id => users.find(u => u.id === id)?.name || id).join(' ＋ ')}</small></div>)}</div></section>}
        {c.pendingCorrection && <section className="panel correction-preview"><div className="section-title"><h2>台帳修正案</h2><span className="badge">最終承認後に原文へ反映</span></div><p className="muted">{c.pendingCorrection.reason}</p><div className="correction-compare"><div><small>現在の原文</small><p>{c.directive.text}</p></div><ArrowRight size={18} /><div><small>修正案</small><p>{c.pendingCorrection.directive.text}</p></div></div><div className="tags">{c.pendingCorrection.directive.topics.map(topic => <span key={topic}>{topic}</span>)}</div></section>}
        {can && <section className="panel decision">
            <h2>{step.type === 'final' ? '重要度の選定・最終入庫' : '内容確認'}</h2>
            {step.type === 'final' && <div className="select-grid">{[[importance, setImportance, ['重要', '標準', '参考'], '重要度'], [priority, setPriority, ['P1', 'P2', 'P3'], '優先度'], [category, setCategory, ['主知識', '副知識'], '区分']].map(([value, set, options, label]) => <label key={label}>{label}<select disabled={c.votes.length > 0} value={value} onChange={e => set(e.target.value)}>{options.map(v => <option key={v}>{v}</option>)}</select></label>)}</div>}
            <label>理由（差戻し・却下時）<textarea rows={2} value={reason} onChange={e => setReason(e.target.value)} placeholder="根拠や追加で確認する内容を記録してください。" /></label>
            <div className="decision-actions"><button className="danger" disabled={busy || !reason.trim()} onClick={() => command('decide', { id: c.id, version: c.version, decision: 'reject', reason })}>却下</button><button className="secondary" disabled={busy || !reason.trim()} onClick={() => command('decide', { id: c.id, version: c.version, decision: 'return', reason })}>差戻し</button><button className="primary" disabled={busy} onClick={() => command('decide', { id: c.id, version: c.version, decision: 'approve', importance, priority, category })}><Check size={17} />承認</button></div>
        </section>}
        {c.status === 'review' && !can && <div className="hint">{c.votes.includes(user.id) ? '承認済み · 他の担当者の確認待ち' : '担当者の確認待ち'}</div>}
        {c.owner === user.id && ['draft', 'returned'].includes(c.status) && <section ref={approvalSection} tabIndex={-1} className="panel approval-setup" aria-label="承認経路の設定">
            <h2>承認経路を設定して申請</h2>{focusApproval && <p className="hint">修正案を保存しました。次に担当者を選択し、「申請」を押してください。まだ承認依頼は送信されていません。</p>}
            {!c.directive && c.status === 'draft' && c.resolved && <label>課題の候補<select value={c.problem} disabled={busy} onChange={e => command('candidate', { id: c.id, version: c.version, problem: e.target.value })}><option>変更の影響範囲</option><option>図面の更新管理</option><option value="hold">どちらでもない・保留</option></select></label>}
            {!c.resolved && <div className="hint">抽出未接続：サンプルでお試しください。</div>}
            <RouteEditor route={route} setRoute={setRoute} users={users.filter(u => isApprover(u))} />
            <button className="primary" disabled={busy || !c.resolved || (!c.directive && c.problem === 'hold') || c.status === 'returned'} onClick={() => command('submit', { id: c.id, version: c.version, problem: c.directive ? undefined : c.problem, route })}>申請 <ArrowRight size={17} /></button>
            {c.status === 'returned' && <p className="muted">追加資料を保存して再申請</p>}
        </section>}
        {c.owner === user.id && !c.directive && ['returned', 'core', 'draft'].includes(c.status) && <section className="panel"><h2>追加資料・改訂</h2><p className="muted">保存後、新しい版で再承認</p><textarea aria-label="追加資料" rows={3} value={supplement} onChange={e => setSupplement(e.target.value)} placeholder="追加の根拠・確認結果を記載してください。" /><button className="secondary" disabled={busy || !supplement.trim()} onClick={async () => { const r = await command('revise', { id: c.id, version: c.version, text: supplement }); if (r) setSupplement(''); }}>新しい版として保存</button></section>}
        <section className="panel"><h2>このカードの履歴</h2>{s.events.filter(e => e.target === c.id).map(e => <div className="event" key={e.id}><span className="event-dot" /><div><b>{e.action}</b><p>{e.actor} {e.detail && ' / ' + e.detail}</p></div><time>{new Date(e.time).toLocaleString('ja-JP')}</time></div>)}{c.versions.map(v => <details key={v.version}><summary>保存された過去の版 v{v.version}</summary><Fields c={v} /></details>)}</section>
    </>;
}
createRoot(document.getElementById('root')).render(<App />);
