import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { emptyState, apply, demoUsers } from '../shared/domain.js';

async function freePort() {
    const server = createServer();
    await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', error => error ? reject(error) : resolve()));
    const port = server.address().port;
    await new Promise(resolve => server.close(resolve));
    return port;
}

test('local snapshot comparison opens a scoped correction and existing approval task', { timeout: 60000 }, async t => {
    const port = await freePort(), origin = `http://127.0.0.1:${port}`;
    const proc = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let logs = '';
    proc.stdout.on('data', bytes => { logs += bytes; });
    proc.stderr.on('data', bytes => { logs += bytes; });
    t.after(async () => { proc.kill(); if (proc.exitCode === null) await new Promise(resolve => proc.once('exit', resolve)); });
    for (let attempt = 0; attempt < 100; attempt++) {
        try { if ((await fetch(origin)).ok) break; } catch {}
        await new Promise(resolve => setTimeout(resolve, 100));
    }

    const state = emptyState();
    let revision = 0;
    const user = demoUsers[0];
    let pageActor = { ...user, role: 'author' };
    const versionId = `localpv_${'a'.repeat(64)}`;
    const version = { id: versionId, label: '合成の最新版（2件）', sourceCommit: 'b'.repeat(40), contentSha256: 'c'.repeat(64), sha256: 'd'.repeat(64), sourceProjectIds: ['source-a'] };
    const originals = [
        { id: 'fixture-compare-left', kind: 'require', text: '**対象条件** を確認し、fixture-compare-right の適用場面と比較する。', scope: '架空の左側範囲', source: 'synthetic fixture left', topics: ['fixture'], sourceProjectId: 'source-a', sourceProjectAttribution: 'source' },
        { id: 'fixture-compare-right', kind: 'require', text: '別の架空条件を確認する。', scope: '架空の右側範囲', source: 'synthetic fixture right', topics: ['fixture'], sourceProjectId: 'source-a', sourceProjectAttribution: 'source' }
    ];
    const workspaces = [];
    const adviceCalls = [];
    const immutableOriginals = structuredClone(originals);
    const immutableVersionHashes = { contentSha256: version.contentSha256, sha256: version.sha256 };
    const pageState = () => ({ revision, payload: state, user: pageActor, users: demoUsers, mode: 'demo' });
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || chromium.executablePath(), headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    await page.route('**/api/**', async route => {
        const url = new URL(route.request().url()), path = url.pathname.replace(/^\/api/, '');
        const json = value => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(value) });
        if (path === '/config') return json({ demo: true, localAuthBypass: true, authMode: 'local-bypass', hostingProvider: 'other' });
        if (path === '/state') return json(pageState());
        if (path === '/ledger-versions') return json({ ready: false, latestVersionId: null, versions: [] });
        if (path === '/local-preview/ledger-versions') return json({ ready: true, latestVersionId: versionId, versions: [version], nextCursor: null });
        if (path === `/local-preview/ledger-versions/${versionId}`) return json({ version, directives: originals, nextCursor: null });
        if (path === '/agent-advice/config') return json({ enabled: true, reason: '', model: 'synthetic-mock', implementation: 'lightweight', executionMode: 'serial', requestTimeoutMs: 1000, methods: [
            { id: 'direct', label: '直接比較', description: 'mock' }, { id: 'memgpt', label: 'MemGPT型', description: 'mock' }, { id: 'ga', label: 'GA型', description: 'mock' }
        ] });
        if (path === '/agent-advice' && route.request().method() === 'POST') {
            const body = route.request().postDataJSON();
            assert.deepEqual(Object.keys(body).sort(), ['directiveId', 'draft', 'ledgerVersionId', 'method', 'question', 'relatedDirectiveIds', 'sourceProjectId', 'version', ...(body.workspaceId ? ['workspaceId'] : [])].sort(), 'local-preview advice uses its strict version and source scoped contract');
            if (body.workspaceId) assert.equal(body.workspaceId, workspaces[0]?.id, 'workspace advice retains the confirmed working-copy identity');
            adviceCalls.push(body);
            return json({ runId: `mock-${body.method}-${adviceCalls.length}`, method: body.method, model: 'synthetic-mock', generatedAt: '2026-02-05T00:00:00.000Z', baseVersion: body.version, contextHash: 'fixture', cacheHit: false, advisory: true, implementation: 'lightweight', classification: 'scope_difference', summary: `合成モック結果 ${body.method}`, proposal: { text: `架空の修正案 ${body.method}。`, scope: '架空の修正範囲', keywords: ['fixture'], reason: '合成テストの提案理由' }, evidence: [], uncertainties: [], checks: [], trace: [], usage: { calls: 1, elapsedMs: 1 } });
        }
        if (path === '/local-preview/ledger-workspaces' && route.request().method() === 'POST') {
            const body = route.request().postDataJSON();
            let workspace = workspaces.find(item => item.projectId === 'demo' && item.sourceProjectId === body.sourceProjectId && item.sourceVersionId === body.sourceVersionId && item.directiveId === body.directiveId);
            if (!workspace) {
                workspace = { id: `workspace-fixture-${workspaces.length + 1}`, projectId: 'demo', sourceProjectId: body.sourceProjectId, sourceVersionId: body.sourceVersionId, ledgerVersionId: body.sourceVersionId, directiveId: body.directiveId, createdBy: user.id, state: 'draft', createdAt: '2026-02-05T00:00:00.000Z', entries: originals.filter(item => item.sourceProjectId === body.sourceProjectId && item.id === body.directiveId).map(directive => ({ directiveId: directive.id, directive: structuredClone(directive), state: 'draft' })), events: [] };
                workspaces.push(workspace); state.ledgerWorkspaces = workspaces; revision++;
            }
            return json({ workspaceId: workspace.id, sourceVersionId: workspace.sourceVersionId, state: workspace.state, createdAt: workspace.createdAt });
        }
        if (path === '/local-preview/ledger-workspaces' && route.request().method() === 'GET') {
            const workspace = workspaces.find(item => item.projectId === 'demo' && item.sourceVersionId === url.searchParams.get('sourceVersionId') && item.sourceProjectId === url.searchParams.get('sourceProjectId') && item.directiveId === url.searchParams.get('directiveId')) || null;
            return json({ workspace });
        }
        if (path.startsWith('/local-preview/ledger-workspaces/') && route.request().method() === 'PUT') {
            const workspaceId = decodeURIComponent(path.split('/')[3]), directiveId = decodeURIComponent(path.split('/')[5]);
            const workspace = workspaces.find(item => item.id === workspaceId);
            const correction = route.request().postDataJSON();
            const entry = workspace.entries.find(item => item.directiveId === directiveId);
            entry.pendingCorrection = { directive: { ...entry.directive, text: correction.text, scope: correction.scope, topics: correction.keywords }, reason: correction.reason, createdAt: '2026-02-05T00:01:00.000Z', actorId: user.id, operatorId: user.id };
            const importedDirective = { ...entry.directive };
            delete importedDirective.sourceProjectId; delete importedDirective.sourceProjectAttribution;
            apply(state, user, demoUsers, 'import_directives', { ledger: JSON.stringify({ directives: [importedDirective] }), consent: true, filename: 'synthetic-fixture.json' });
            const card = state.cards[0];
            card.ledgerVersionId = workspace.sourceVersionId; card.sourceProjectId = workspace.sourceProjectId; card.workspaceId = workspace.id;
            const raw = state.raw.find(item => item.id === card.rawId);
            raw.source = { provider: 'ledger-correction-workspace', internalProjectId: 'demo', sourceProjectId: workspace.sourceProjectId, ledgerVersionId: workspace.sourceVersionId, directiveId, workspaceId: workspace.id };
            apply(state, user, demoUsers, 'correct', { id: card.id, version: card.version, ...correction });
            entry.approvalCardId = card.id;
            revision++;
            return json({ workspaceId, sourceVersionId: workspace.sourceVersionId, directiveId, pendingCorrection: entry.pendingCorrection, cardId: card.id });
        }
        if (path === '/commands' && route.request().method() === 'POST') {
            const body = route.request().postDataJSON();
            if (body.revision !== revision) return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'stale revision' }) });
            const result = apply(state, user, demoUsers, body.command, body.payload);
            revision++;
            return json({ id: result });
        }
        return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: `unmocked synthetic route ${path}` }) });
    });

    await page.goto(origin);
    await page.getByLabel('fixture-compare-left を比較に追加', { exact: true }).check();
    await page.getByLabel('fixture-compare-right を比較に追加', { exact: true }).check();
    await page.getByRole('button', { name: '食い違いを比較', exact: true }).click();
    const restrictedComparison = page.getByRole('region', { name: '知識の比較', exact: true });
    await expect(restrictedComparison.locator('.network-comparison-advice')).toBeVisible();
    await expect(restrictedComparison.getByRole('button', { name: 'AI参考案を作成', exact: true })).toBeDisabled();
    await expect(restrictedComparison.getByRole('status').filter({ hasText: 'AI参考案を作成できる権限がありません。' })).toBeVisible();
    await expect(restrictedComparison.getByLabel('修正後の指示')).toBeVisible();
    await expect(restrictedComparison.getByRole('button', { name: '確認して作業コピーを準備', exact: true })).toHaveCount(0);
    assert.equal(adviceCalls.length, 0, 'a role without correction authorization cannot call source advice');
    pageActor = user;
    await page.reload();
    await expect(page.getByLabel('台帳の日付', { exact: true })).toHaveValue(versionId);
    await page.getByLabel('fixture-compare-left を比較に追加', { exact: true }).check();
    await page.getByLabel('fixture-compare-right を比較に追加', { exact: true }).check();
    await page.getByRole('button', { name: '食い違いを比較', exact: true }).click();
    const comparison = page.getByRole('region', { name: '知識の比較', exact: true });
    await expect(comparison.locator('.network-comparison-advice')).toBeVisible();
    await expect(comparison.locator('.agent-methods input[type="checkbox"]:checked')).toHaveCount(3);
    await page.getByLabel('参考案を作る対象', { exact: true }).selectOption('source:' + versionId + ':fixture-compare-right');
    await comparison.getByLabel('修正後の指示').fill('Synthetic current human draft for source advice.');
    await comparison.getByLabel('適用範囲').fill('Synthetic current human scope.');
    await comparison.getByLabel('キーワード').fill('fixture, human');
    await comparison.getByLabel('修正理由').fill('Synthetic current human reason.');
    await comparison.getByLabel('特に確認したいこと（任意）').fill('Synthetic question scoped to this comparison.');
    await expect(comparison.locator('strong')).toContainText('対象条件');
    await expect(comparison.locator('mark.network-conflict-reference')).toHaveText('fixture-compare-right');
    await page.getByRole('button', { name: 'AI参考案を作成', exact: true }).click();
    const gaResult = comparison.locator('.agent-result').filter({ hasText: /^GA型/ });
    await expect(comparison.locator('.agent-result')).toHaveCount(3);
    await expect(gaResult).toHaveCount(1);
    await expect(gaResult).toContainText('合成モック結果 ga');
    await expect(comparison.locator('.agent-result').filter({ hasText: /^直接比較/ })).toContainText('合成モック結果 direct');
    await expect(comparison.locator('.agent-result').filter({ hasText: /^MemGPT型/ })).toContainText('合成モック結果 memgpt');
    assert.deepEqual(adviceCalls.map(call => call.method), ['direct', 'memgpt', 'ga']);
    assert.ok(adviceCalls.every(call => call.ledgerVersionId === versionId && call.sourceProjectId === 'source-a' && call.directiveId === 'fixture-compare-right' && call.version === 1 && call.relatedDirectiveIds.length === 1 && call.relatedDirectiveIds[0] === 'fixture-compare-left'), 'all methods stay within the selected ledger version, source project, directive, and comparison scope');
    assert.ok(adviceCalls.every(call => call.question === 'Synthetic question scoped to this comparison.' && call.draft.text === 'Synthetic current human draft for source advice.' && call.draft.scope === 'Synthetic current human scope.' && call.draft.keywords.join(', ') === 'fixture, human' && call.draft.reason === 'Synthetic current human reason.'), 'all methods receive the current unsaved human draft and question');
    await page.getByLabel('参考案を作る対象', { exact: true }).selectOption('source:' + versionId + ':fixture-compare-left');
    await expect(comparison.locator('.agent-result')).toHaveCount(0);
    await page.getByLabel('参考案を作る対象', { exact: true }).selectOption('source:' + versionId + ':fixture-compare-right');
    await expect(comparison.locator('.agent-result')).toHaveCount(3);
    await expect(comparison.getByLabel('修正後の指示')).toHaveValue('Synthetic current human draft for source advice.');
    await expect(comparison.getByLabel('特に確認したいこと（任意）')).toHaveValue('Synthetic question scoped to this comparison.');
    await page.getByRole('button', { name: '直接比較の詳細・変更案を見る', exact: true }).click();
    await expect(comparison.getByLabel('修正後の指示')).toHaveValue('Synthetic current human draft for source advice.');
    await page.getByRole('button', { name: 'GA型の詳細・変更案を見る', exact: true }).click();
    await expect(comparison.getByLabel('修正後の指示')).toHaveValue('Synthetic current human draft for source advice.');
    const revisionBeforeAdopt = revision;
    await page.getByRole('button', { name: 'この案で修正フォームを開く', exact: true }).click();
    await expect(page.getByRole('region', { name: '修正作業コピーの確認' })).toHaveCount(0);
    await expect(comparison.getByLabel('修正後の指示')).toHaveValue('架空の修正案 ga。');
    await expect(comparison.getByLabel('適用範囲')).toHaveValue('架空の修正範囲');
    await expect(comparison.getByLabel('キーワード')).toHaveValue('fixture');
    await expect(comparison.getByLabel('修正理由')).toHaveValue(/合成テストの提案理由/);
    assert.equal(revision, revisionBeforeAdopt, 'adopting a proposal only fills the correction form');
    assert.equal(workspaces.length, 0, 'workspace initialization waits for explicit confirmation');
    await expect(comparison.getByRole('button', { name: '保存して承認タスクを開く', exact: true })).toBeDisabled();
    await comparison.getByLabel('適用範囲').fill('Synthetic manual scope before workspace confirmation.');
    await page.getByRole('button', { name: '直接比較の詳細・変更案を見る', exact: true }).click();
    await page.getByRole('button', { name: 'GA型の詳細・変更案を見る', exact: true }).click();
    await expect(comparison.getByLabel('適用範囲')).toHaveValue('Synthetic manual scope before workspace confirmation.');
    await page.getByLabel('参考案を作る対象', { exact: true }).selectOption('source:' + versionId + ':fixture-compare-left');
    await page.getByLabel('参考案を作る対象', { exact: true }).selectOption('source:' + versionId + ':fixture-compare-right');
    await expect(comparison.getByLabel('修正後の指示')).toHaveValue('架空の修正案 ga。');
    await expect(comparison.getByLabel('適用範囲')).toHaveValue('Synthetic manual scope before workspace confirmation.');
    await comparison.getByRole('button', { name: '確認して作業コピーを準備', exact: true }).click();
    await expect(page.getByRole('region', { name: '修正作業コピーの確認' })).toContainText('架空の修正案 ga。');
    assert.deepEqual(originals, immutableOriginals, 'adopting a proposal does not change the source snapshot');
    assert.deepEqual({ contentSha256: version.contentSha256, sha256: version.sha256 }, immutableVersionHashes, 'source snapshot hashes remain unchanged through advice and adoption');
    await page.getByLabel('この指示の修正作業コピーを作成または再利用することを確認しました。').check();
    await page.getByRole('button', { name: '確認して修正フォームを開く', exact: true }).click();
    await expect(page.getByText('作業コピーを編集中', { exact: true })).toBeVisible();
    assert.deepEqual(workspaces[0].entries.map(entry => entry.directiveId), ['fixture-compare-right'], 'confirmation creates only the selected directive workspace');
    await page.getByRole('button', { name: '原本に戻る', exact: true }).click();
    await page.getByLabel('fixture-compare-left を比較に追加', { exact: true }).check();
    await page.getByLabel('fixture-compare-right を比較に追加', { exact: true }).check();
    await page.getByRole('button', { name: '食い違いを比較', exact: true }).click();
    const restoredComparison = page.getByRole('region', { name: '知識の比較', exact: true });
    await expect(restoredComparison.locator('.agent-result')).toHaveCount(3);
    await expect(restoredComparison.getByLabel('修正後の指示')).toHaveValue('架空の修正案 ga。');
    await expect(restoredComparison.getByLabel('適用範囲')).toHaveValue('Synthetic manual scope before workspace confirmation.');
    await page.getByRole('button', { name: 'この版の作業コピーを開く', exact: true }).click();
    await expect(page.getByText('作業コピーを編集中', { exact: true })).toBeVisible();
    await page.locator('.network-result > button').click();
    await page.getByRole('button', { name: '作業コピーに修正を保存', exact: true }).click();
    await expect(page.getByLabel('修正後の指示')).toHaveValue('架空の修正案 ga。');
    await expect(page.getByLabel('適用範囲')).toHaveValue('Synthetic manual scope before workspace confirmation.');
    await expect(page.getByLabel('修正理由')).toHaveValue(/合成テストの提案理由/);
    await page.getByLabel('特に確認したいこと（任意）').fill('Synthetic workspace-specific question.');
    await page.getByRole('button', { name: 'AI参考案を作成', exact: true }).click();
    await expect(page.locator('.agent-result')).toHaveCount(1);
    assert.equal(adviceCalls.at(-1).workspaceId, workspaces[0].id, 'workspace advice carries the confirmed scoped workspace ID');
    assert.deepEqual(adviceCalls.at(-1).relatedDirectiveIds, ['fixture-compare-left'], 'workspace advice preserves the source comparison relation');
    await page.getByRole('button', { name: '原本に戻る', exact: true }).click();
    await page.getByLabel('fixture-compare-left を比較に追加', { exact: true }).check();
    await page.getByLabel('fixture-compare-right を比較に追加', { exact: true }).check();
    await page.getByRole('button', { name: '食い違いを比較', exact: true }).click();
    await expect(page.getByRole('region', { name: '知識の比較', exact: true }).locator('.agent-result')).toHaveCount(3);
    await page.getByRole('button', { name: 'この版の作業コピーを開く', exact: true }).click();
    await page.locator('.network-result > button').click();
    await page.getByRole('button', { name: '作業コピーに修正を保存', exact: true }).click();
    await expect(page.locator('.agent-result')).toHaveCount(1);
    await expect(page.getByLabel('特に確認したいこと（任意）')).toHaveValue('Synthetic workspace-specific question.');
    await expect(page.getByRole('button', { name: '保存して承認タスクを開く', exact: true })).toBeEnabled();
    await expect(page.locator('.detail-title')).toHaveCount(0);
    await expect(page.locator('.approval-setup')).toHaveCount(0);
    await page.getByRole('button', { name: '保存して承認タスクを開く', exact: true }).click();
    await expect(page.getByRole('heading', { name: '承認経路を設定して申請', exact: true })).toBeVisible();
    await expect(page.locator('.detail-title')).toContainText('別の架空条件を確認する。');
    await expect(page.locator('.approval-setup')).toContainText('修正案を保存しました。次に担当者を選択');
    await expect(page.locator('.correction-preview')).toContainText('架空の修正案 ga。');
    assert.equal(state.cards[0].directive.text, '別の架空条件を確認する。', 'opening the approval task does not modify the immutable source text');
    assert.equal(state.cards[0].pendingCorrection.directive.text, '架空の修正案 ga。');
    await page.getByRole('button', { name: '申請', exact: true }).click();
    await expect(page.getByText('承認申請', { exact: true })).toHaveCount(0);
    await page.getByRole('navigation').getByRole('button', { name: '操作履歴', exact: true }).click();
    await expect(page.getByRole('heading', { name: '操作履歴', exact: true })).toBeVisible();
    await expect(page.locator('.event').first()).toContainText('承認申請');
    assert.equal(workspaces[0].sourceProjectId, 'source-a');
    assert.equal(workspaces[0].sourceVersionId, versionId);
    assert.equal(workspaces[0].directiveId, 'fixture-compare-right');
    assert.deepEqual(workspaces[0].entries.map(entry => entry.directiveId), ['fixture-compare-right'], 'the correction workspace remains scoped to one directive');
    assert.deepEqual(originals, immutableOriginals, 'saving into the workspace leaves the source snapshot unchanged');
    assert.deepEqual({ contentSha256: version.contentSha256, sha256: version.sha256 }, immutableVersionHashes, 'workspace saves do not change source snapshot hashes');
    assert.deepEqual(errors, []);
    assert.ok(!logs.includes('Error'), logs);
});
