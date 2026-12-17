import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseLedger } from './directives.js';
export const demoUsers = [{ id: 'author', name: '藤井 美咲', role: 'designer' }, { id: 'reviewer', name: '田中 健一', role: 'designer' }, { id: 'senior', name: '佐藤 直樹', role: 'senior' }, { id: 'manager', name: '山本 葵', role: 'supervisor' }, { id: 'it', name: '伊藤 遥', role: 'it' }];
export const sampleText = '[01] 藤井：接続部の変更で周辺部品との干渉が心配です。\n[02] 田中：関連図面を洗い出して、組付けと工具の操作空間を確認しましょう。\n[03] 佐藤：単一部品の変更でも組付けに影響します。工具の種類と必要寸法は未確認です。';
export const emptyState = () => ({ raw: [], cards: [], cores: [], events: [], directiveImports: [] });
export const canApprove = role => ['designer', 'senior', 'supervisor'].includes(role);
const fail = (msg, status = 400) => { throw Object.assign(new Error(msg), { status }); };
const event = (s, actor, action, id, detail = '') => s.events.unshift({ id: randomUUID(), actor: actor.name, action, target: id, detail, time: new Date().toISOString() });
const person = (users, id) => users.find(u => u.id === id);
export function extract(text) {
    const known = text.trim() === sampleText.trim();
    return { title: known ? '接続部変更時の関連資料の確認' : '新規資料の知識候補', problem: known ? '変更の影響範囲' : '未確認', conditions: known ? '接続部の変更が周辺部品に影響する案件' : '未確認', action: known ? '関連図面を洗い出し、組付けと工具の操作空間を確認する。' : '未確認', rationale: known ? '単一部品の変更でも組付けに影響しうるため。' : '未確認', limits: known ? '工具の種類と必要寸法は未確認。責任者へ確認する。' : '資料に基づく内容確認が必要です。', evidence: known ? '発言 02–03' : '提出資料（未検証）', claim: 'unverified', resolved: known, simulation: true };
}
export function validateRoute(route, users) {
    if (!Array.isArray(route) || route.length < 3 || route.length > 8) fail('確認工程と最終承認者を設定してください。');
    const final = route.at(-1);
    if (final.type !== 'final' || final.assignees.length !== 2 || new Set(final.assignees).size !== 2) fail('最終入庫には異なる2名が必要です。');
    if (!final.assignees.some(id => person(users, id)?.role === 'senior')) fail('シニア設計者を含めてください。');
    for (const r of route) { if (!r.label?.trim() || !r.assignees?.length || r.assignees.some(id => !canApprove(person(users, id)?.role))) fail('担当者が無効です。'); }
    if (route.slice(0, -1).some(r => r.type !== 'review' || r.assignees.length !== 1)) fail('前工程は1名の確認者を指定してください。');
}
export function apply(s, actor, users, command, p) {
    if (command === 'import_directives') {
        if (!p.consent) fail('保存・利用許可の確認が必要です。');
        const { directives, ...metadata } = parseLedger(p.ledger);
        const existing = new Map(s.cards.filter(c => c.directive).map(c => [c.directive.id, c.directive]));
        const fresh = [], conflicts = [];
        let skipped = 0;
        for (const instruction of directives) {
            if (!existing.has(instruction.id)) fresh.push(instruction);
            else if (isDeepStrictEqual(existing.get(instruction.id), instruction)) skipped++;
            else conflicts.push(instruction.id);
        }
        if (conflicts.length) fail(`既存の指示と内容が異なります（上書きしません）: ${conflicts.slice(0, 8).join(', ')}${conflicts.length > 8 ? ` ほか ${conflicts.length - 8} 件` : ''}`, 409);
        if (!fresh.length) return { imported: 0, skipped };
        const importedAt = new Date().toISOString();
        const batch = { id: randomUUID(), filename: p.filename || '', importedAt, directiveIds: fresh.map(directive => directive.id), ...metadata };
        (s.directiveImports ??= []).unshift(batch);
        const rows = fresh.map(directive => {
            const raw = { id: 'RAW-' + randomUUID(), owner: actor.id, text: JSON.stringify(directive, null, 2), files: [], revision: 1, scope: 'project', createdAt: importedAt, source: { provider: 'directive-ledger', batchId: batch.id } };
            const title = Array.from(directive.text.replace(/\s+/g, ' '));
            const card = {
                id: 'KC-' + randomUUID(), rawId: raw.id, rawRevision: 1, owner: actor.id, version: 1, versions: [],
                directive, title: title.slice(0, 90).join('') + (title.length > 90 ? '…' : ''),
                problem: directive.scope, conditions: directive.scope, action: directive.text, evidence: directive.source,
                claim: 'unverified', resolved: true, simulation: false, status: 'draft', route: [], step: 0,
                votes: [], importance: '重要', priority: 'P2', category: '副知識', createdAt: importedAt
            };
            return { raw, card };
        });
        s.raw.unshift(...rows.map(row => row.raw));
        s.cards.unshift(...rows.map(row => row.card));
        for (const { card } of rows) event(s, actor, '台帳取込・草案生成', card.id, card.directive.id);
        return { imported: fresh.length, skipped };
    }
    if (command === 'create') {
        if (!p.consent) fail('保存・利用許可の確認が必要です。');
        if (!p.text?.trim() && !p.files?.length) fail('資料を追加してください。');
        const raw = { id: 'RAW-' + randomUUID().slice(0, 8), owner: actor.id, text: p.text || '', files: p.files || [], revision: 1, scope: 'project', createdAt: new Date().toISOString() };
        const c = { id: 'KC-' + randomUUID().slice(0, 8), rawId: raw.id, rawRevision: 1, owner: actor.id, version: 1, versions: [], ...extract(raw.text), status: 'draft', route: [], step: 0, votes: [], importance: '重要', priority: 'P2', category: '副知識', createdAt: raw.createdAt };
        s.raw.unshift(raw); s.cards.unshift(c); event(s, actor, '資料受領・候補生成', c.id, 'デモ抽出'); return c.id;
    }
    const c = s.cards.find(c => c.id === p.id); if (!c) fail('カードが見つかりません。', 404);
    if (p.version !== c.version) fail('版が更新されました。再読み込みしてください。', 409);
    if (command === 'correct') {
        if (!c.directive || c.owner !== actor.id || !['returned', 'core', 'draft'].includes(c.status)) fail('この台帳知識の修正案は作成できません。', 403);
        const text = typeof p.text === 'string' ? p.text.trim() : '';
        const scope = typeof p.scope === 'string' ? p.scope.trim() : '';
        const reason = typeof p.reason === 'string' ? p.reason.trim() : '';
        const keywords = Array.isArray(p.keywords) ? [...new Set(p.keywords.map(keyword => typeof keyword === 'string' ? keyword.trim() : '').filter(Boolean))] : c.directive.topics;
        if (!text || text.length > 12000 || !scope || scope.length > 500 || !reason || reason.length > 2000) fail('修正内容・適用範囲・理由を確認してください。');
        if (keywords.length > 80 || keywords.some(keyword => keyword.length > 160)) fail('キーワードは80件まで、各160文字以内にしてください。');
        const directive = { ...c.directive, text, scope, ...(keywords.length ? { topics: keywords } : { topics: [] }) };
        if (isDeepStrictEqual(directive, c.directive)) fail('現在の内容と同じため、修正案を作成できません。');
        c.versions.push(structuredClone({ ...c, versions: [] }));
        c.version++;
        c.status = 'draft';
        c.step = 0;
        c.votes = [];
        c.route = [];
        c.pendingCorrection = { directive, reason, createdAt: new Date().toISOString(), actorId: actor.id };
        event(s, actor, '台帳修正案を作成', c.id, `v${c.version} / ${reason}`);
        return c.id;
    }
    if (command === 'candidate') {
        if (c.owner !== actor.id || c.status !== 'draft' || c.directive) fail('このカードの候補は変更できません。', 403);
        if (!['変更の影響範囲', '図面の更新管理', 'hold'].includes(p.problem)) fail('候補が無効です。');
        c.problem = p.problem; event(s, actor, p.problem === 'hold' ? '候補を保留' : '候補を選択', c.id, p.problem); return c.id;
    }
    if (command === 'submit') {
        if (c.owner !== actor.id) fail('申請者のみ操作できます。', 403);
        if (c.status !== 'draft') fail('申請可能な状態ではありません。');
        validateRoute(p.route, users);
        const problem = c.directive?.scope ?? p.problem;
        if (!problem || (!c.directive && ['hold', '未確認'].includes(problem)) || !c.resolved) fail('未確認の候補は保留してください。資料を追加し、再確認が必要です。');
        c.problem = problem; c.claim = 'hypothesis'; c.route = p.route; c.step = 0; c.votes = []; c.status = 'review'; event(s, actor, '承認申請', c.id); return c.id;
    }
    if (command === 'revise') {
        if (c.owner !== actor.id || !['returned', 'core', 'draft'].includes(c.status)) fail('このカードは改訂できません。', 403);
        if (c.directive) fail('台帳知識は知識ネットワークから修正案を作成してください。', 400);
        if (!p.text?.trim()) fail('追加資料を入力してください。');
        c.versions.push(structuredClone({ ...c, versions: [] })); c.version++; c.status = 'draft'; c.step = 0; c.votes = [];
        const r = s.raw.find(r => r.id === c.rawId); r.versions ??= []; r.versions.push({ revision: r.revision, text: r.text }); r.revision++; r.text += '\n\n[追加資料 ' + r.revision + ']\n' + p.text;
        c.limits = p.text; c.rawRevision = r.revision; event(s, actor, '資料追加・新しい版', c.id, 'v' + c.version); return c.id;
    }
    if (command !== 'decide') fail('操作が無効です。');
    if (!canApprove(actor.role)) fail('IT技術者は承認・差戻し・却下できません。', 403);
    if (c.status !== 'review') fail('審査中のカードではありません。');
    const step = c.route[c.step]; if (!step.assignees.includes(actor.id)) fail('この工程の担当者ではありません。', 403);
    if (c.votes.includes(actor.id)) fail('この版には既に承認済みです。', 409);
    if (['return', 'reject'].includes(p.decision)) {
        if (!p.reason?.trim()) fail('理由を入力してください。');
        c.status = p.decision === 'return' ? 'returned' : 'rejected'; c.votes = []; event(s, actor, p.decision === 'return' ? '差戻し' : '却下', c.id, p.reason); return c.id;
    }
    if (p.decision !== 'approve') fail('判断が無効です。');
    if (step.type === 'final') {
        validateRoute(c.route, users);
        if (!['重要', '標準', '参考'].includes(p.importance) || !['P1', 'P2', 'P3'].includes(p.priority) || !['主知識', '副知識'].includes(p.category)) fail('選定基準を選択してください。');
        const terms = { importance: p.importance, priority: p.priority, category: p.category };
        if (c.votes.length && Object.keys(terms).some(k => terms[k] !== c[k])) fail('先の承認者と同じ選定基準への合意が必要です。');
        Object.assign(c, terms); c.votes.push(actor.id); event(s, actor, '最終承認', c.id, `v${c.version} / ${c.votes.length}/2`);
        if (c.votes.length === 2) {
            if (c.pendingCorrection) {
                const r = s.raw.find(raw => raw.id === c.rawId);
                if (!r) fail('取込元の台帳原文が見つかりません。', 409);
                r.versions ??= [];
                r.versions.push({ revision: r.revision, text: r.text, recordedAt: new Date().toISOString() });
                r.revision++;
                r.text = JSON.stringify(c.pendingCorrection.directive, null, 2);
                c.directive = structuredClone(c.pendingCorrection.directive);
                const title = Array.from(c.directive.text.replace(/\s+/g, ' '));
                c.title = title.slice(0, 90).join('') + (title.length > 90 ? '…' : '');
                c.problem = c.directive.scope;
                c.conditions = c.directive.scope;
                c.action = c.directive.text;
                c.evidence = c.directive.source;
                c.rawRevision = r.revision;
                c.pendingCorrection = undefined;
                event(s, actor, '承認済み修正を台帳原文へ反映', c.id, `v${c.version}`);
            }
            c.status = 'core';
            s.cores.unshift({ id: 'CORE-' + randomUUID().slice(0, 8), cardId: c.id, approvedVersion: c.version, snapshot: structuredClone(c), approvers: [...c.votes], approvedAt: new Date().toISOString() });
            event(s, actor, 'コアDB登録', c.id);
        }
    } else { c.step++; c.votes = []; event(s, actor, step.label + ' 承認', c.id); }
    return c.id;
}
export function seed() { const s = emptyState(); const id = apply(s, demoUsers[0], demoUsers, 'create', { text: sampleText, consent: true }); const c = s.cards[0]; c.title = '接続部変更時の関連資料の確認'; return s; }

// Source versions are immutable. Only an explicit finalization creates the
// working copy used by the existing correction and approval commands.
export function finalizeLedgerVersion(s, actor, users, { version, ledger, consent }) {
    if (!canApprove(actor.role)) fail('承認用の台帳は設計担当者が確定してください。', 403);
    if (!consent) fail('この版を承認対象にすることを確認してください。');
    if (s.ledgerBaseline) {
        if (s.ledgerBaseline.versionId !== version.id || s.ledgerBaseline.sha256 !== version.sha256) fail('承認対象の台帳は確定済みです。自動取得した別の版には切り替わりません。', 409);
        return { imported: 0, baseline: s.ledgerBaseline, cardIds: s.ledgerBaseline.cardIds };
    }
    // Use a separate staging state: legacy/manual imports can contain the same
    // directive IDs, but must not prevent or overwrite this final working copy.
    const staged = emptyState();
    apply(staged, actor, users, 'import_directives', { ledger: JSON.stringify(ledger), filename: version.filename, consent: true });
    for (const raw of staged.raw) raw.source = { ...raw.source, provider: 'dated-ledger', ledgerVersionId: version.id, sha256: version.sha256 };
    for (const card of staged.cards) card.ledgerVersionId = version.id;
    for (const batch of staged.directiveImports) batch.ledgerVersionId = version.id;
    const baseline = { versionId: version.id, label: version.label, date: version.date, filename: version.filename, sha256: version.sha256, finalizedAt: new Date().toISOString(), finalizedBy: actor.id, cardIds: staged.cards.map(card => card.id) };
    s.raw.unshift(...staged.raw);
    s.cards.unshift(...staged.cards);
    (s.directiveImports ??= []).unshift(...staged.directiveImports);
    s.events.unshift(...staged.events);
    s.ledgerBaseline = baseline;
    event(s, actor, '承認用の台帳を確定', version.id, version.filename);
    return { imported: staged.cards.length, baseline, cardIds: baseline.cardIds };
}

// V2 corrections are drafts owned by their confirmed source-version workspace.
// They never flow through legacy card/core approval state or mutate the source.
export function saveLedgerWorkspaceCorrection({ state, projectId, workspaceId, directiveId, actor, text, scope, keywords, reason, now = () => new Date().toISOString() }) {
    if (!canApprove(actor?.role)) fail('この操作は許可されていません。', 403);
    const workspace = state.ledgerWorkspaces?.find(item => item.id === workspaceId && item.projectId === projectId);
    if (!workspace) fail('作業コピーが見つかりません。', 404);
    if (workspace.state !== 'draft') fail('草案の作業コピーのみ修正できます。', 409);
    const entry = workspace.entries.find(item => item.directiveId === directiveId);
    if (!entry) fail('作業コピーが見つかりません。', 404);
    const current = entry.pendingCorrection?.directive || entry.directive;
    const nextText = typeof text === 'string' ? text.trim() : '';
    const nextScope = typeof scope === 'string' ? scope.trim() : '';
    const nextReason = typeof reason === 'string' ? reason.trim() : '';
    const nextKeywords = Array.isArray(keywords) ? [...new Set(keywords.map(value => typeof value === 'string' ? value.trim() : '').filter(Boolean))] : current.topics;
    if (!nextText || nextText.length > 12000 || !nextScope || nextScope.length > 500 || !nextReason || nextReason.length > 2000) fail('修正内容・適用範囲・理由を確認してください。');
    if (nextKeywords.length > 80 || nextKeywords.some(value => value.length > 160)) fail('キーワードは80件まで、各160文字以内にしてください。');
    const directive = { ...entry.directive, text: nextText, scope: nextScope, ...(nextKeywords.length ? { topics: nextKeywords } : { topics: [] }) };
    if (isDeepStrictEqual(directive, entry.directive)) fail('現在の内容と同じため、修正案を作成できません。');
    const createdAt = now();
    entry.pendingCorrection = { directive, reason: nextReason, createdAt, actorId: actor.id };
    workspace.events.push({ type: 'correction-drafted', at: createdAt, actorId: actor.id, directiveId });
    return { workspaceId, sourceVersionId: workspace.sourceVersionId, directiveId, state: workspace.state, pendingCorrection: structuredClone(entry.pendingCorrection) };
}
