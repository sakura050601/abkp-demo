import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CalendarDays, ChevronRight, Info, RefreshCw, Search } from 'lucide-react';
import KnowledgeGraph from './KnowledgeGraph.jsx';
import './LedgerVersions.css';

const capturedTime = new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});
const WORKING = 'working', REGISTERED = 'registered';
const compactVersionLabel = version => version?.captureKind === 'historical-local-archive'
    ? `初期データ（${version.directiveCount}件）`
    : version?.sequence
        ? `v${String(version.sequence).padStart(4, '0')} · ${version.date || new Date(version.capturedAt).toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo' })}（${version.directiveCount}件）`
    : String(version?.label || '').replace(/\s*（ローカルファイル）$/, '');

// One graph workspace. Selecting a source version never changes the separately
// pinned approval copy; only explicit finalization creates that working copy.
export default function LedgerVersions({
    request, user, baseline, command, busy, showCards, cards = [], imports = [], raw = [],
    directiveIds, clearFilter, commandError, onCorrectionSaved, open
}) {
    const [catalog, setCatalog] = useState(null), [versionId, setVersionId] = useState('');
    const [snapshot, setSnapshot] = useState(null), [catalogError, setCatalogError] = useState(''), [snapshotError, setSnapshotError] = useState('');
    const [catalogLoading, setCatalogLoading] = useState(true), [snapshotLoading, setSnapshotLoading] = useState(false), [reload, setReload] = useState(0);
    const [confirming, setConfirming] = useState(false), [confirmed, setConfirmed] = useState(false);
    const [workspaceCreated, setWorkspaceCreated] = useState(null), [diff, setDiff] = useState(null), [diffLoading, setDiffLoading] = useState(false), [diffError, setDiffError] = useState('');
    const [workspace, setWorkspace] = useState(null), [workspaceActive, setWorkspaceActive] = useState(false), [workspaceError, setWorkspaceError] = useState('');
    const [comparisonFormDrafts, setComparisonFormDrafts] = useState({}), [comparisonQuestionDrafts, setComparisonQuestionDrafts] = useState({}), [comparisonAdviceStates, setComparisonAdviceStates] = useState({}), [comparisonTarget, setComparisonTarget] = useState(null);
    const [compareVersionId, setCompareVersionId] = useState('');
    const [sourceFilter, setSourceFilter] = useState('all');
    const versionInfo = useRef(null);
    const current = useRef({ baseline, directiveIds });
    current.current = { baseline, directiveIds };

    useEffect(() => {
        const closeOutside = event => {
            if (versionInfo.current?.open && !versionInfo.current.contains(event.target)) versionInfo.current.open = false;
        };
        const closeEscape = event => {
            if (event.key === 'Escape' && versionInfo.current?.open) {
                versionInfo.current.open = false;
                versionInfo.current.querySelector('summary')?.focus();
            }
        };
        document.addEventListener('pointerdown', closeOutside);
        document.addEventListener('keydown', closeEscape);
        return () => {
            document.removeEventListener('pointerdown', closeOutside);
            document.removeEventListener('keydown', closeEscape);
        };
    }, []);

    useEffect(() => {
        let active = true;
        const controller = new AbortController();
        setCatalogLoading(true); setCatalogError(''); setSnapshot(null); setVersionId('');
        setConfirming(false); setConfirmed(false);
        request('/ledger-versions', { signal: controller.signal }).then(async legacy => {
            if (!active) return;
            const { baseline: pinned, directiveIds: filter } = current.current;
            let data = legacy;
            try {
                let page;
                try { page = await request('/local-preview/ledger-versions?limit=100', { signal: controller.signal }); }
                catch (error) { if (error.name === 'AbortError') throw error; }
                if (page?.ready) {
                    const versions = [...page.versions];
                    while (page.nextCursor) {
                        page = await request(`/local-preview/ledger-versions?limit=100&cursor=${encodeURIComponent(page.nextCursor)}`, { signal: controller.signal });
                        versions.push(...page.versions);
                    }
                    data = { ...page, versions, isLocalPreview: true };
                } else {
                    page = await request('/v2/ledger-versions?limit=100', { signal: controller.signal });
                    const versions = [...page.versions];
                    while (page.nextCursor) {
                        page = await request(`/v2/ledger-versions?limit=100&cursor=${encodeURIComponent(page.nextCursor)}`, { signal: controller.signal });
                        versions.push(...page.versions);
                    }
                    if (versions.length) data = { ...page, versions, isV2: true };
                }
            } catch (error) { if (error.name === 'AbortError') throw error; }
            setCatalog(data);
            setCompareVersionId(data.isV2 ? data.versions.find(version => version.id !== data.latestVersionId)?.id || '' : '');
            setVersionId(filter ? REGISTERED : data.latestVersionId || (pinned ? WORKING : REGISTERED));
            setCatalogLoading(false);
        }).catch(e => {
            if (!active) return;
            setCatalogError(e.message); setCatalogLoading(false);
            setVersionId(current.current.directiveIds || !current.current.baseline ? REGISTERED : WORKING);
        });
        return () => { active = false; controller.abort(); };
    }, [reload, request]);

    useEffect(() => {
        if (directiveIds) {
            setVersionId(REGISTERED); setConfirming(false); setConfirmed(false);
        }
    }, [directiveIds]);

    useEffect(() => {
        setSnapshot(null); setSnapshotError(''); setConfirming(false); setConfirmed(false);
        if (!versionId || versionId === WORKING || versionId === REGISTERED) {
            setSnapshotLoading(false);
            return;
        }
        let active = true;
        const controller = new AbortController();
        setSnapshotLoading(true);
        const loadSnapshot = async () => {
            if (!catalog?.isV2 && !catalog?.isLocalPreview) return request(`/ledger-versions/${encodeURIComponent(versionId)}`, { signal: controller.signal });
            const filterQuery = sourceFilter === 'unclassified' ? '&classification=unclassified'
                : sourceFilter.startsWith('source:') ? `&sourceProjectId=${encodeURIComponent(sourceFilter.slice(7))}` : '';
            const endpoint = catalog.isLocalPreview ? '/local-preview/ledger-versions' : '/v2/ledger-versions';
            let page = await request(`${endpoint}/${encodeURIComponent(versionId)}?limit=1000${filterQuery}`, { signal: controller.signal });
            const directives = [...page.directives];
            while (page.nextCursor) {
                page = await request(`${endpoint}/${encodeURIComponent(versionId)}?limit=1000&cursor=${encodeURIComponent(page.nextCursor)}${filterQuery}`, { signal: controller.signal });
                directives.push(...page.directives);
            }
            return { version: page.version, directives, v2: catalog.isV2, localPreview: catalog.isLocalPreview };
        };
        loadSnapshot().then(data => {
            if (active) { setSnapshot(data); setSnapshotLoading(false); }
        }).catch(e => { if (active) { setSnapshotError(e.message); setSnapshotLoading(false); } });
        return () => { active = false; controller.abort(); };
    }, [versionId, request, catalog?.isV2, catalog?.isLocalPreview, sourceFilter]);

    useEffect(() => {
        let active = true;
        setWorkspace(null); setWorkspaceActive(false); setWorkspaceError('');
        if (!snapshot?.v2) return () => { active = false; };
        const workspaceApi = snapshot.localPreview ? '/local-preview/ledger-workspaces' : '/v2/ledger-workspaces';
        request(`${workspaceApi}?sourceVersionId=${encodeURIComponent(snapshot.version.id)}`).then(result => {
            if (active) setWorkspace(result.workspace);
        }).catch(error => { if (active) setWorkspaceError(error.message); });
        return () => { active = false; };
    }, [snapshot?.version?.id, snapshot?.v2, snapshot?.localPreview, request]);

    const baselineIds = useMemo(() => new Set(baseline?.cardIds || []), [baseline?.cardIds]);
    const approvalCards = useMemo(() => cards.filter(card => baselineIds.has(card.id)), [cards, baselineIds]);
    const sourceCards = useMemo(() => (snapshot?.directives || snapshot?.ledger.directives || []).map(directive => ({
        id: `source:${snapshot.version.id}:${directive.id}`, directive, title: directive.text,
        ledgerVersionId: snapshot.version.id, version: 1, versions: [], status: 'source', owner: null,
        sourceCommit: snapshot.version.sourceCommit,
        sourceProjectId: directive.sourceProjectId, sourceProjectAttribution: directive.sourceProjectAttribution
    })), [snapshot]);
    const workspaceCards = useMemo(() => (workspace?.entries || []).map(entry => ({
        id: `workspace:${workspace.id}:${entry.directiveId}`, directive: entry.directive, title: entry.directive.text,
        ledgerVersionId: workspace.sourceVersionId, version: 1, versions: [], status: 'draft', owner: user.id,
        sourceProjectId: workspace.sourceProjectId || entry.directive.sourceProjectId,
        sourceCommit: snapshot?.version.sourceCommit, sourceRecordSha256: entry.sourceRecordSha256,
        workspaceId: workspace.id, pendingCorrection: entry.pendingCorrection
    })), [workspace, snapshot?.version?.sourceCommit, user.id]);
    const working = versionId === WORKING;
    const registered = versionId === REGISTERED;
    const source = Boolean(versionId && !working && !registered);
    const versionWorkspaceEnabled = Boolean(snapshot?.v2 || snapshot?.localPreview);
    const workspaceMode = Boolean(source && versionWorkspaceEnabled && workspaceActive && workspace?.sourceVersionId === snapshot.version.id);
    const latest = source && versionId === catalog?.latestVersionId;
    const loading = catalogLoading || (source && snapshotLoading);
    const error = catalogError || snapshotError;
    const canFinalize = ['designer', 'senior', 'supervisor'].includes(user.role);
    const hasOtherCards = cards.some(card => card.directive && !baselineIds.has(card.id));
    const showRegistered = !baseline || hasOtherCards || registered || directiveIds;
    const metadata = source ? snapshot?.version : working ? catalog?.versions.find(version => version.id === baseline?.versionId) : null;
    const displayedCards = workspaceMode ? workspaceCards : working ? approvalCards : registered ? cards : sourceCards;
    const versionLabel = working ? `承認・修正用コピー：${baseline?.label || ''}` : registered ? '登録済みの知識' : snapshot?.version.label || compactVersionLabel(snapshot?.version);

    function selectVersion(value) {
        if (versionInfo.current) versionInfo.current.open = false;
        setSnapshot(null); setSnapshotError(''); setVersionId(value); setConfirming(false); setConfirmed(false); setSourceFilter('all');
        if (value !== REGISTERED && directiveIds) clearFilter?.();
    }
    async function finalize() {
        if (!confirmed || !snapshot || busy || (baseline && !versionWorkspaceEnabled)) return;
        if (versionWorkspaceEnabled) {
            const workspaceApi = snapshot.localPreview ? '/local-preview/ledger-workspaces' : '/v2/ledger-workspaces';
            const result = await request(workspaceApi, { method: 'POST', body: JSON.stringify({ sourceVersionId: snapshot.version.id, confirm: true, idempotencyKey: `confirm-${snapshot.version.id}` }) });
            setWorkspaceCreated(result);
            const loaded = await request(`${workspaceApi}?sourceVersionId=${encodeURIComponent(snapshot.version.id)}`);
            setWorkspace(loaded.workspace); setWorkspaceActive(true);
            setConfirming(false);
            return;
        }
        const result = await command('finalize_ledger_version', { versionId: snapshot.version.id, consent: true });
        if (result) selectVersion(WORKING);
    }
    async function saveWorkspaceCorrection(card, correction) {
        const workspaceApi = snapshot.localPreview ? '/local-preview/ledger-workspaces' : '/v2/ledger-workspaces';
        const saved = await request(`${workspaceApi}/${encodeURIComponent(workspace.id)}/entries/${encodeURIComponent(card.directive.id)}`, { method: 'PUT', body: JSON.stringify(correction) });
        const scopeQuery = `sourceVersionId=${encodeURIComponent(snapshot.version.id)}&sourceProjectId=${encodeURIComponent(card.sourceProjectId || '')}&directiveId=${encodeURIComponent(card.directive.id)}`;
        const loaded = await request(`${workspaceApi}?${scopeQuery}`);
        setWorkspace(loaded.workspace);
        return saved;
    }
    async function confirmLocalWorkspace(card) {
        const workspaceApi = '/local-preview/ledger-workspaces';
        await request(workspaceApi, { method: 'POST', body: JSON.stringify({
            sourceVersionId: snapshot.version.id, sourceProjectId: card.sourceProjectId, directiveId: card.directive.id,
            confirm: true, idempotencyKey: `confirm-${snapshot.version.id}`
        }) });
        const scopeQuery = `sourceVersionId=${encodeURIComponent(snapshot.version.id)}&sourceProjectId=${encodeURIComponent(card.sourceProjectId)}&directiveId=${encodeURIComponent(card.directive.id)}`;
        const loaded = await request(`${workspaceApi}?${scopeQuery}`);
        setWorkspace(loaded.workspace);
        setWorkspaceActive(true);
        return loaded.workspace;
    }
    async function loadDiff() {
        if (!catalog?.isV2 || !compareVersionId || compareVersionId === versionId) return;
        setDiff(null); setDiffError(''); setDiffLoading(true);
        try { setDiff(await request(`/v2/ledger-diffs?fromVersionId=${encodeURIComponent(compareVersionId)}&toVersionId=${encodeURIComponent(versionId)}`)); }
        catch (error) { setDiffError(error.message); }
        finally { setDiffLoading(false); }
    }

    const toolbarStart = <label className="ledger-compact-version" title={versionLabel || '台帳の版・日付'}>
        <CalendarDays size={16} aria-hidden="true" /><span className="ledger-visually-hidden">台帳の版・日付</span>
        <select aria-label="台帳の日付" value={versionId} disabled={busy || catalogLoading} onChange={e => selectVersion(e.target.value)}>
            {!versionId && <option value="">台帳を確認しています…</option>}
            {baseline && <option value={WORKING}>承認・修正用 · {compactVersionLabel(metadata?.id === baseline.versionId ? metadata : baseline)}</option>}
            {(catalog?.versions || []).map(version => <option key={version.id} value={version.id}>{compactVersionLabel(version)} · {version.id === catalog.latestVersionId ? '最新原本' : '原本'}</option>)}
            {showRegistered && <option value={REGISTERED}>{baseline ? '登録済み知識（手動取込を含む）' : '登録済みの知識'}</option>}
        </select>
    </label>;
    const sourceFilterControl = (catalog?.isV2 || catalog?.isLocalPreview) && source && snapshot ? <label className="ledger-source-filter">来源项目<select aria-label="来源项目分类" value={sourceFilter} onChange={event => setSourceFilter(event.target.value)}><option value="all">全部来源</option>{(catalog.versions.find(version => version.id === versionId)?.sourceProjectIds || []).map(sourceProjectId => <option key={sourceProjectId} value={`source:${sourceProjectId}`}>{sourceProjectId}</option>)}<option value="unclassified">未分类</option></select></label> : null;
    const toolbarEnd = <div className="ledger-toolbar-actions">
        {sourceFilterControl}
        {source && !loading && <span className="ledger-mode-chip" title={workspaceMode ? '修正は確認済み作業コピー内に保存されます。' : '取得元の台帳は閲覧のみです。'}>{workspaceMode ? '作業コピーを編集中' : latest ? '最新版を表示' : '過去の版を表示'}</span>}
        {source && workspace && !workspaceMode && <button className="secondary" onClick={() => setWorkspaceActive(true)}>この版の作業コピーを開く</button>}
        {workspaceMode && <button className="secondary" onClick={() => setWorkspaceActive(false)}>原本に戻る</button>}
        {source && snapshot && !snapshot.localPreview && (!baseline || versionWorkspaceEnabled) && canFinalize && <button className="secondary ledger-finalize-button" disabled={busy} onClick={() => { setConfirming(value => !value); setConfirmed(false); setWorkspaceCreated(null); }}>{versionWorkspaceEnabled ? 'この版の作業コピーを作成' : 'この版を承認用に確定'}</button>}
        {catalog?.isV2 && source && <label className="ledger-diff-select">比較する版<select aria-label="差分の比較元" value={compareVersionId} onChange={event => { setCompareVersionId(event.target.value); setDiff(null); }}><option value="">比較する版を選択</option>{catalog.versions.filter(version => version.id !== versionId).map(version => <option key={version.id} value={version.id}>{compactVersionLabel(version)}</option>)}</select><button className="text-button" disabled={!compareVersionId || diffLoading} onClick={loadDiff}>差分を表示</button></label>}
        <button className="ledger-tool-button" aria-label="最新版を確認" title="最新版を確認" disabled={busy || catalogLoading} onClick={() => setReload(value => value + 1)}><RefreshCw size={17} /></button>
        <details ref={versionInfo} className="ledger-info-menu">
            <summary aria-label="版・取得情報" title="版・取得情報"><Info size={17} /></summary>
            <div className="ledger-info-popover">
                <strong>版・取得情報</strong>
                {versionLabel && <p>{versionLabel}</p>}
                {(metadata || (working && baseline)) && <p>ファイル：{metadata?.filename || baseline?.filename}</p>}
                {source && <p>取得元の原本は閲覧のみです。</p>}
                {metadata?.dateKind === 'captured' && <p>取得元：{metadata.sourceFilename}<br />取得日時（日本時間）：{capturedTime.format(new Date(metadata.capturedAt))}<br />内容に変化があったときの取得日時です。元ファイルの生成日時ではありません。</p>}
                {baseline ? <><strong>承認対象：{baseline.label}</strong><p>表示する版を変えても、承認対象は変わりません。修正は独立した承認用コピーで行います。</p>{!working && <button className="text-button" disabled={busy} onClick={() => selectVersion(WORKING)}>承認用コピーで修正<ChevronRight size={14} /></button>}<button className="text-button" onClick={() => showCards?.(new Set(baseline.cardIds))}>承認用のカードを見る<ChevronRight size={14} /></button></>
                    : source && snapshot ? <p>台帳の更新が終わったら、使用する最終版を承認用に確定します。</p> : null}
                {!catalogLoading && !catalogError && catalog && !catalog.versions.length && <p>自動取得した台帳はまだありません。毎日の更新後、ここで最新と過去の版を選べます。</p>}
            </div>
        </details>
    </div>;
    const graphReady = !loading && (working || registered || (source && snapshot));

    return <section className="ledger-page unified-graph-page" aria-label="版を選んで確認する知識ネットワーク">
        <h1 className="ledger-visually-hidden">知識ネットワーク</h1>
        {error && <div role="alert" className="alert">{error}<button className="text-button" onClick={() => setReload(value => value + 1)}>再試行</button></div>}
        {!graphReady && <div className="graph-toolbar ledger-loading-toolbar">{toolbarStart}<label className="search"><Search size={18} /><input aria-label="知識ネットワークを検索" placeholder="キーワード・指示 ID・本文を検索" disabled /></label>{toolbarEnd}</div>}
        {confirming && (!baseline || versionWorkspaceEnabled) && snapshot && <section className="panel ledger-confirm" aria-label="承認対象の確認"><h2>{versionWorkspaceEnabled ? `${compactVersionLabel(snapshot.version)} の作業コピーを作成` : `${snapshot.version.label} を承認対象にします`}</h2><p>{versionWorkspaceEnabled ? '選択した不変版を元に、独立した草案の作業コピーを作成します。既存の承認済み知識は変更しません。' : 'この台帳の承認用コピーを作成します。以後、自動取得される別の日付の台帳には切り替わりません。'}</p>{snapshot.ledger?.incomplete && <p className="hint">取得元には未完了の注記があります。最終版として利用できることを確認してください。</p>}
            <label className="checkbox"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />{versionWorkspaceEnabled ? 'この版から新しい作業コピーを作成することを確認しました。' : '台帳の更新が完了し、この版を承認に使用することを確認しました。'}</label>
            <div className="form-bottom"><button className="secondary" disabled={busy} onClick={() => setConfirming(false)}>キャンセル</button><button className="primary" disabled={busy || !confirmed} onClick={finalize}>{versionWorkspaceEnabled ? '作業コピーを作成する' : '承認用に確定する'}</button></div>
        </section>}
        {workspaceCreated && <p className="ledger-workspace-created" role="status">作業コピーを作成しました（{workspaceCreated.workspaceId}、状態：{workspaceCreated.state}）。</p>}
        {workspaceError && <p className="ledger-workspace-error" role="alert">作業コピーを読み込めませんでした：{workspaceError}</p>}
        {catalog?.isV2 && (diffLoading || diffError || diff) && <section className="ledger-diff-panel" aria-label="版の差分">
            {diffLoading && <p role="status">差分を読み込んでいます…</p>}
            {diffError && <p role="alert">{diffError}</p>}
            {diff && <><h2>版の差分</h2><p>追加 {diff.counts.added} · 削除 {diff.counts.removed} · 変更 {diff.counts.modified} · 変更なし {diff.counts.unchanged}</p>
                {['added', 'removed', 'modified'].map(type => <details key={type}><summary>{({ added: '追加', removed: '削除', modified: '変更' })[type]}（{diff.counts[type]}）</summary><ul>{diff[type].map(item => <li key={item.id}><strong>{item.id}</strong>{type === 'modified' ? <span>{item.text ? `：${item.text.before} → ${item.text.after}` : ''}{item.attributes?.map(attribute => ` ${attribute.name} を変更`).join('')}</span> : <span>：{item.text}</span>}</li>)}</ul></details>)}</>}
        </section>}
        {loading && <p className="ledger-loading-message" role="status">台帳を読み込んでいます…</p>}
        {graphReady && <KnowledgeGraph
            hideHeading hideBatchFilter={!registered || imports.length < 2}
            toolbarStart={toolbarStart} toolbarEnd={toolbarEnd}
            cards={displayedCards} user={user} readOnly={source} agentRequest={request} busy={busy}
            comparisonFormDrafts={comparisonFormDrafts} onComparisonFormDraftsChange={setComparisonFormDrafts}
            comparisonQuestionDrafts={comparisonQuestionDrafts} onComparisonQuestionDraftsChange={setComparisonQuestionDrafts}
            comparisonAdviceStates={comparisonAdviceStates} onComparisonAdviceStatesChange={setComparisonAdviceStates}
            comparisonTarget={comparisonTarget} onComparisonTargetChange={setComparisonTarget}
            {...(!source ? {
                agentRequest: request, command, busy, open, commandError, onCorrectionSaved,
                imports, raw, directiveIds: registered ? directiveIds : null, clearFilter
            } : workspaceMode ? { workspaceCorrection: true, localPreviewApprovalMode: Boolean(snapshot?.localPreview), agentRequest: request,
                onWorkspaceCorrectionSave: saveWorkspaceCorrection, onCorrectionSaved, busy, commandError: workspaceError }
                : snapshot?.localPreview ? { agentRequest: request, localPreviewCorrection: true, onWorkspaceConfirm: confirmLocalWorkspace,
                    onWorkspaceCorrectionSave: saveWorkspaceCorrection, onCorrectionSaved, busy, commandError: workspaceError }
                : snapshot?.v2 ? { agentRequest: request, busy } : {})}
        />}
    </section>;
}
