import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { writeCatalogFixture } from './ledger-fixtures.js';
import { emptyState, apply, demoUsers, seed } from '../shared/domain.js';

test('one compact graph prioritizes ledger content, switches history and keeps approval separate', { timeout: 60000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'ledger-browser-'));
    const catalogDir = join(dir, 'catalog');
    const manifest = await writeCatalogFixture(catalogDir);
    const origin = 'http://127.0.0.1:4418';
    const proc = spawn(process.execPath, ['server/index.js'], { env: { ...process.env, NODE_ENV: 'test', ABKP_BIND_HOST: '127.0.0.1', PORT: '4418', DEMO_MODE: 'true', DEMO_AUTH_BYPASS: 'true', DATA_DIR: join(dir, 'state'), LEDGER_PROJECT_ID: 'demo', LEDGER_CATALOG_DIR: catalogDir }, stdio: 'pipe' });
    let logs = '';
    proc.stderr.on('data', bytes => { logs += bytes; });
    t.after(async () => { proc.kill(); if (proc.exitCode === null) await new Promise(resolve => proc.once('exit', resolve)); await rm(dir, { recursive: true, force: true }); });
    for (let i = 0; i < 80; i++) {
        try { if ((await fetch(`${origin}/api/health`)).ok) break; } catch {}
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    const initial = await (await fetch(`${origin}/api/state`)).json();
    await page.goto(origin);
    await expect(page.getByRole('heading', { name: '知識ネットワーク', exact: true })).toHaveCount(1);
    const navigation = page.getByRole('navigation');
    await expect(navigation.getByRole('button').first()).toHaveText('知識ネットワーク');
    await expect(navigation.getByRole('button', { name: '設計台帳', exact: true })).toHaveCount(0);
    await expect(page.getByRole('tablist')).toHaveCount(0);
    await expect(page.getByRole('region', { name: '知識ネットワーク図', exact: true })).toHaveCount(1);
    await expect(page.locator('.graph-toolbar')).toHaveCount(1);
    await expect(page.locator('.ledger-info-menu[open]')).toHaveCount(0);
    const graphBox = await page.getByRole('region', { name: '知識ネットワーク図', exact: true }).boundingBox();
    assert.ok(graphBox && graphBox.y < 360 && graphBox.height >= 400, 'ledger content must occupy the first screen instead of a large configuration header');
    await expect(page.getByLabel('台帳の日付', { exact: true })).toHaveValue(manifest.latestVersionId);
    await expect(page.getByText('最新版：周辺部品と工具の操作空間を確認する。', { exact: true })).toBeVisible();
    assert.equal((await (await fetch(`${origin}/api/state`)).json()).revision, initial.revision);
    const outputDir = process.env.LEDGER_SCREENSHOT_DIR || '/tmp/abkp-ledger-screenshots';
    await mkdir(outputDir, { recursive: true });
    await page.screenshot({ path: join(outputDir, 'ledger-latest.png'), fullPage: true });
    await page.getByLabel('台帳の日付', { exact: true }).selectOption(manifest.versions[1].id);
    await expect(page.getByText('初版：周辺部品との干渉を確認する。', { exact: true })).toBeVisible();
    await expect(page.getByText('過去の版を表示', { exact: true })).toBeVisible();
    await expect(page.getByText('最新版：周辺部品と工具の操作空間を確認する。', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('表示する台帳', { exact: true })).toHaveCount(0);
    await expect(page.locator('.network-result')).toHaveCount(2);
    await page.locator('.network-result > button').first().click();
    await expect(page.getByRole('button', { name: '修正案を作成', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '承認・詳細を見る', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'この版を承認用に確定', exact: true }).click();
    await page.getByLabel('台帳の更新が完了し、この版を承認に使用することを確認しました。').check();
    await page.getByRole('button', { name: '承認用に確定する', exact: true }).click();
    await expect(page.getByLabel('台帳の日付', { exact: true })).toHaveValue('working');
    await expect(page.getByText('承認対象：2026-12-07', { exact: true })).toBeHidden();
    await page.locator('.ledger-info-menu > summary').click();
    await expect(page.getByText('承認対象：2026-12-07', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.ledger-info-menu[open]')).toHaveCount(0);
    await expect(page.getByRole('region', { name: '知識ネットワーク図', exact: true })).toHaveCount(1);
    await expect(page.locator('.network-result')).toHaveCount(2);
    await page.locator('.network-result > button').first().click();
    await expect(page.getByRole('button', { name: '修正案を作成', exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByLabel('台帳の日付', { exact: true })).toHaveValue(manifest.latestVersionId);
    await page.locator('.ledger-info-menu > summary').click();
    await expect(page.getByText('承認対象：2026-12-07', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    const state = await (await fetch(`${origin}/api/state`)).json();
    assert.equal(state.payload.ledgerBaseline.versionId, manifest.versions[1].id);
    assert.equal(state.payload.cards.filter(card => card.ledgerVersionId).length, 2);
    assert.equal(state.payload.cards.some(card => card.status === 'review'), false);
    await page.locator('.network-result > button').first().click();
    await expect(page.getByRole('button', { name: '修正案を作成', exact: true })).toHaveCount(0);
    assert.equal((await (await fetch(`${origin}/api/state`)).json()).revision, state.revision, 'browsing the newer source must not change the finalized working copy');
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'mobile should not overflow');
    await expect.poll(() => page.getByRole('navigation').evaluate(element => element.getBoundingClientRect().right)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: join(outputDir, 'ledger-mobile.png'), fullPage: true, animations: 'disabled' });
    assert.deepEqual(errors, []);
    assert.equal(logs, '');
});

test('v2 mock browser switches versions, displays diff, and creates an isolated confirmed workspace', { timeout: 60000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'ledger-v2-browser-'));
    const catalogDir = join(dir, 'catalog');
    await writeCatalogFixture(catalogDir);
    const origin = 'http://127.0.0.1:4419';
    const proc = spawn(process.execPath, ['server/index.js'], { env: { ...process.env, NODE_ENV: 'test', ABKP_BIND_HOST: '127.0.0.1', LEDGER_V2_MOCK_PROVIDER: 'true', LEDGER_V2_MOCK_PROJECT_ID: 'demo', LEDGER_V2_MOCK_DIRECTIVE_COUNT: '1000', PORT: '4419', DEMO_MODE: 'true', DEMO_AUTH_BYPASS: 'true', DATA_DIR: join(dir, 'state'), LEDGER_PROJECT_ID: 'demo', LEDGER_CATALOG_DIR: catalogDir }, stdio: 'pipe' });
    let logs = '';
    proc.stderr.on('data', bytes => { logs += bytes; });
    t.after(async () => { proc.kill(); if (proc.exitCode === null) await new Promise(resolve => proc.once('exit', resolve)); await rm(dir, { recursive: true, force: true }); });
    for (let i = 0; i < 80; i++) {
        try { if ((await fetch(`${origin}/api/health`)).ok) break; } catch {}
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await page.route('**/api/agent-advice/config', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ enabled: true, model: 'synthetic-fixture', executionMode: 'serial', methods: [
        { id: 'direct', label: '直接比較', description: 'synthetic fixture' }, { id: 'memgpt', label: 'MemGPT型', description: 'synthetic fixture' }, { id: 'ga', label: 'GA型', description: 'synthetic fixture' }
    ] }) }));
    const adviceCalls = [];
    await page.route('**/api/agent-advice', async route => {
        const body = route.request().postDataJSON();
        adviceCalls.push(body);
        const method = body.method;
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
            runId: `synthetic-v2-${method}-${adviceCalls.length}`, method, model: 'synthetic-fixture', generatedAt: new Date().toISOString(),
            baseVersion: body.version, contextHash: 'synthetic-v2-context', cacheHit: false, advisory: true, implementation: 'synthetic',
            classification: 'scope_difference', summary: `合成 V2 参考案 ${method}`, proposal: {
                text: 'Synthetic proposed V2 source text.', scope: 'Synthetic proposed V2 scope', keywords: ['source-fixture'], reason: 'Synthetic V2 source rationale.'
            }, evidence: [], uncertainties: [], checks: [], trace: [], usage: { calls: 1, elapsedMs: 12 }
        }) });
    });
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    const before = await (await fetch(`${origin}/api/state`)).json();
    await page.goto(origin);
    await expect(page.getByLabel('台帳の日付', { exact: true })).toHaveValue('lv2_aaaaaaaaaaaa_00000002_2222222222222222');
    await expect(page.locator('.network-result')).toHaveCount(20);
    const sourceFilter = page.getByLabel('来源项目分类', { exact: true });
    await expect(sourceFilter.locator('option')).toHaveCount(4);
    await Promise.all([
        page.waitForResponse(response => response.url().includes('sourceProjectId=fictional-source-a') && response.ok()),
        sourceFilter.selectOption('source:fictional-source-a')
    ]);
    await page.locator('.network-result > button').first().click();
    await expect(page.getByText('fictional-source-a（来源）', { exact: true })).toBeVisible();
    await Promise.all([
        page.waitForResponse(response => response.url().includes('classification=unclassified') && response.ok()),
        sourceFilter.selectOption('unclassified')
    ]);
    await expect(page.getByText('架空の容量試験指示 1。', { exact: true })).toBeVisible();
    assert.ok(await page.locator('.network-result > button').count() > 0, 'unclassified filter leaves matching synthetic entries visible');
    await sourceFilter.selectOption('all');
    await expect(page.getByRole('region', { name: '知識ネットワーク図', exact: true })).toBeVisible();
    await Promise.all([
        page.waitForResponse(response => response.url().includes('/lv2_aaaaaaaaaaaa_00000001_1111111111111111?') && response.ok()),
        page.getByLabel('台帳の日付', { exact: true }).selectOption('lv2_aaaaaaaaaaaa_00000001_1111111111111111')
    ]);
    await page.locator('.network-result > button').first().click();
    await expect(page.getByText('fictional-source-a（推断）', { exact: true })).toBeVisible();
    await page.getByLabel('台帳の日付', { exact: true }).selectOption('lv2_aaaaaaaaaaaa_00000002_2222222222222222');
    await expect(page.getByText('最新版を表示', { exact: true })).toBeVisible();
    await page.getByLabel('差分の比較元', { exact: true }).selectOption('lv2_aaaaaaaaaaaa_00000001_1111111111111111');
    await page.getByRole('button', { name: '差分を表示', exact: true }).click();
    await expect(page.getByText('追加 1 · 削除 1 · 変更 0 · 変更なし 1', { exact: true })).toBeVisible();
    await page.getByText('追加（1）', { exact: true }).click();
    await expect(page.getByText('fixture-new', { exact: true })).toBeVisible();
    const originalVersionId = 'lv2_aaaaaaaaaaaa_00000002_2222222222222222';
    const originalHashBefore = await (await fetch(`${origin}/api/v2/ledger-versions/${originalVersionId}?sourceProjectId=fictional-source-a`)).json();
    const revisionBeforeDraft = (await (await fetch(`${origin}/api/state`)).json()).revision;
    await sourceFilter.selectOption('source:fictional-source-a');
    await page.getByLabel('fixture-stable を比較に追加', { exact: true }).check();
    await page.getByLabel('fixture-capacity-0003 を比較に追加', { exact: true }).check();
    await page.getByRole('button', { name: '食い違いを比較', exact: true }).click();
    const sourceComparison = page.getByRole('region', { name: '知識の比較', exact: true });
    await expect(sourceComparison.locator('.network-comparison-advice')).toBeVisible();
    await expect(sourceComparison.locator('.network-comparison-editor')).toBeVisible();
    const methodCheckboxes = sourceComparison.locator('.agent-methods input[type="checkbox"]');
    await expect(methodCheckboxes).toHaveCount(3);
    await expect(methodCheckboxes.nth(0)).toBeEnabled();
    await expect(methodCheckboxes.nth(1)).toBeEnabled();
    await expect(methodCheckboxes.nth(2)).toBeEnabled();
    const generateSourceAdvice = sourceComparison.getByRole('button', { name: 'AI参考案を作成', exact: true });
    await expect(generateSourceAdvice).toBeEnabled();
    await sourceComparison.getByLabel('修正後の指示').fill('Synthetic unsaved v2 source draft.');
    await sourceComparison.getByLabel('適用範囲').fill('Synthetic source scope draft.');
    await sourceComparison.getByLabel('キーワード').fill('source, fixture');
    await sourceComparison.getByLabel('修正理由').fill('Synthetic source reason draft.');
    await sourceComparison.getByLabel('特に確認したいこと（任意）').fill('Synthetic source-specific question.');
    await sourceComparison.locator('.agent-methods input[type="checkbox"]').nth(1).uncheck();
    await sourceComparison.locator('.agent-methods input[type="checkbox"]').nth(1).check();
    await expect(sourceComparison.getByRole('button', { name: '作業コピーに保存', exact: true })).toHaveCount(0);
    await expect(sourceComparison.getByLabel('修正後の指示')).toHaveValue('Synthetic unsaved v2 source draft.');
    await generateSourceAdvice.click();
    await expect(sourceComparison.locator('.agent-result')).toHaveCount(3);
    await expect(sourceComparison.locator('.agent-result').filter({ hasText: '合成 V2 参考案 direct' })).toBeVisible();
    assert.deepEqual(adviceCalls.map(call => call.method), ['direct', 'memgpt', 'ga']);
    assert.ok(adviceCalls.every(call => {
        const scope = call.sourceContext;
        return scope?.ledgerVersionId === originalVersionId && scope.sourceProjectId === 'fictional-source-a'
            && scope.directiveId === 'fixture-stable' && scope.relatedDirectiveIds.length === 1
            && scope.relatedDirectiveIds[0] === 'fixture-capacity-0003' && scope.workspaceId === undefined
            && call.question === 'Synthetic source-specific question.' && call.draft.text === 'Synthetic unsaved v2 source draft.'
            && call.draft.scope === 'Synthetic source scope draft.' && call.draft.keywords.join(', ') === 'source, fixture'
            && call.draft.reason === 'Synthetic source reason draft.';
    }), 'raw source advice carries the selected version, source project, target, comparison IDs, and unsaved form draft');
    await sourceComparison.getByRole('button', { name: '直接比較の詳細・変更案を見る', exact: true }).click();
    await expect(sourceComparison.getByRole('region', { name: '直接比較の変更プレビュー' })).toContainText('Synthetic proposed V2 source text.');
    await expect(sourceComparison.getByRole('button', { name: 'この案で修正フォームを開く', exact: true })).toBeEnabled();
    await sourceComparison.getByRole('button', { name: 'この案で修正フォームを開く', exact: true }).click();
    await expect(sourceComparison.getByLabel('修正後の指示')).toHaveValue('Synthetic proposed V2 source text.');
    await expect(sourceComparison.getByLabel('適用範囲')).toHaveValue('Synthetic proposed V2 scope');
    await expect(sourceComparison.getByLabel('修正理由')).toHaveValue(/Synthetic V2 source rationale/);
    await expect(sourceComparison.getByRole('button', { name: '作業コピーに保存', exact: true })).toHaveCount(0);
    assert.equal((await (await fetch(`${origin}/api/state`)).json()).revision, revisionBeforeDraft, 'AI generation and form adoption do not create or write a workspace');
    await sourceComparison.getByLabel('修正後の指示').fill('Synthetic unsaved v2 source draft.');
    await sourceComparison.getByLabel('適用範囲').fill('Synthetic source scope draft.');
    await sourceComparison.getByLabel('修正理由').fill('Synthetic source reason draft.');
    await sourceComparison.getByLabel('参考案を作る対象').selectOption(`source:${originalVersionId}:fixture-capacity-0003`);
    await expect(sourceComparison.getByLabel('修正後の指示')).toHaveValue('架空の容量試験指示 3。');
    await expect(sourceComparison.getByLabel('特に確認したいこと（任意）')).toHaveValue('');
    await sourceComparison.getByLabel('参考案を作る対象').selectOption(`source:${originalVersionId}:fixture-stable`);
    await expect(sourceComparison.getByLabel('修正後の指示')).toHaveValue('Synthetic unsaved v2 source draft.');
    await expect(sourceComparison.getByLabel('特に確認したいこと（任意）')).toHaveValue('Synthetic source-specific question.');
    await page.getByLabel('台帳の日付', { exact: true }).selectOption('lv2_aaaaaaaaaaaa_00000001_1111111111111111');
    await expect(page.getByLabel('台帳の日付', { exact: true })).toHaveValue('lv2_aaaaaaaaaaaa_00000001_1111111111111111');
    await page.getByLabel('台帳の日付', { exact: true }).selectOption(originalVersionId);
    await sourceFilter.selectOption('source:fictional-source-a');
    await page.getByLabel('fixture-stable を比較に追加', { exact: true }).check();
    await page.getByLabel('fixture-capacity-0003 を比較に追加', { exact: true }).check();
    await page.getByRole('button', { name: '食い違いを比較', exact: true }).click();
    const restoredComparison = page.getByRole('region', { name: '知識の比較', exact: true });
    await restoredComparison.getByLabel('参考案を作る対象').selectOption(`source:${originalVersionId}:fixture-stable`);
    await expect(restoredComparison.getByLabel('修正後の指示')).toHaveValue('Synthetic unsaved v2 source draft.');
    await expect(restoredComparison.getByLabel('特に確認したいこと（任意）')).toHaveValue('Synthetic source-specific question.');
    assert.equal((await (await fetch(`${origin}/api/state`)).json()).revision, revisionBeforeDraft, 'editing the original source creates no workspace or approval data');
    const originalHashAfter = await (await fetch(`${origin}/api/v2/ledger-versions/${originalVersionId}?sourceProjectId=fictional-source-a`)).json();
    assert.deepEqual(originalHashAfter.version, originalHashBefore.version, 'source version hashes remain unchanged by comparison and draft edits');
    assert.deepEqual(originalHashAfter.directives, originalHashBefore.directives, 'source snapshot records remain unchanged by comparison and draft edits');
    await expect(restoredComparison.getByRole('button', { name: 'AI参考案を作成', exact: true })).toBeEnabled();
    await expect(restoredComparison.locator('.agent-result')).toHaveCount(3);
    await expect(restoredComparison.getByRole('button', { name: 'この版から新しい作業コピーを作成することを確認しました。', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '作業コピーを作成する', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'この版の作業コピーを作成', exact: true }).click();
    await page.getByLabel('この版から新しい作業コピーを作成することを確認しました。').check();
    await page.getByRole('button', { name: '作業コピーを作成する', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: '作業コピーを作成しました' })).toBeVisible();
    await expect(page.getByText('作業コピーを編集中', { exact: true })).toBeVisible();
    await page.locator('.network-result > button').first().click();
    await page.getByRole('button', { name: '作業コピーに修正を保存', exact: true }).click();
    await page.getByLabel('修正後の指示').fill('架空のブラウザー作業コピー修正文。');
    await page.getByLabel('適用範囲').fill('架空の限定範囲');
    await page.getByRole('textbox', { name: 'キーワード', exact: true }).fill('fixture, browser');
    await page.getByLabel('修正理由').fill('ブラウザー合成テストの修正理由');
    await Promise.all([
        page.waitForResponse(response => response.url().includes('/api/v2/ledger-workspaces/') && response.request().method() === 'PUT' && response.ok()),
        page.getByRole('button', { name: '作業コピーに保存', exact: true }).click()
    ]);
    const after = await (await fetch(`${origin}/api/state`)).json();
    assert.equal(after.payload.ledgerWorkspaces.length, 1);
    assert.equal(after.payload.ledgerWorkspaces[0].entries.length, 1000);
    const correctedEntry = after.payload.ledgerWorkspaces[0].entries.find(entry => entry.pendingCorrection);
    assert.ok(correctedEntry, 'the form saved a correction to a workspace entry');
    assert.equal(correctedEntry.pendingCorrection.directive.text, '架空のブラウザー作業コピー修正文。');
    assert.notEqual(correctedEntry.directive.text, '架空のブラウザー作業コピー修正文。');
    assert.deepEqual({ raw: after.payload.raw, cards: after.payload.cards, cores: after.payload.cores, events: after.payload.events, ledgerBaseline: after.payload.ledgerBaseline }, { raw: before.payload.raw, cards: before.payload.cards, cores: before.payload.cores, events: before.payload.events, ledgerBaseline: before.payload.ledgerBaseline });
    assert.deepEqual(errors, []);
    assert.equal(logs, '');
});

test('v2 selects the latest immutable original when the pinned baseline already matches it', { timeout: 60000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'ledger-v2-pinned-browser-'));
    const catalogDir = join(dir, 'catalog'), dataDir = join(dir, 'state');
    await writeCatalogFixture(catalogDir);
    await mkdir(dataDir, { recursive: true });
    const payload = seed();
    payload.ledgerBaseline = { versionId: 'lv2_aaaaaaaaaaaa_00000002_2222222222222222', sha256: 'f'.repeat(64), label: '架空の最新固定版', cardIds: [] };
    await writeFile(join(dataDir, 'state.json'), JSON.stringify({ revision: 7, payload }));
    const origin = 'http://127.0.0.1:4420';
    const proc = spawn(process.execPath, ['server/index.js'], { env: { ...process.env, NODE_ENV: 'test', ABKP_BIND_HOST: '127.0.0.1', LEDGER_V2_MOCK_PROVIDER: 'true', LEDGER_V2_MOCK_PROJECT_ID: 'demo', PORT: '4420', DEMO_MODE: 'true', DEMO_AUTH_BYPASS: 'true', DATA_DIR: dataDir, LEDGER_PROJECT_ID: 'demo', LEDGER_CATALOG_DIR: catalogDir }, stdio: 'pipe' });
    let logs = '';
    proc.stderr.on('data', bytes => { logs += bytes; });
    t.after(async () => { proc.kill(); if (proc.exitCode === null) await new Promise(resolve => proc.once('exit', resolve)); await rm(dir, { recursive: true, force: true }); });
    for (let i = 0; i < 80; i++) {
        try { if ((await fetch(`${origin}/api/health`)).ok) break; } catch {}
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto(origin);
    await expect(page.getByLabel('台帳の日付', { exact: true })).toHaveValue('lv2_aaaaaaaaaaaa_00000002_2222222222222222');
    await expect(page.getByText('最新版を表示', { exact: true })).toBeVisible();
    await expect(page.getByText('架空の最新固定版', { exact: true })).toHaveCount(0);
    assert.equal((await (await fetch(`${origin}/api/state`)).json()).revision, 7, 'defaulting to the original does not mutate the pinned baseline');
    assert.equal(logs, '');
});

test('v2 graph details render an unknown synthetic kind as a neutral label with its raw value', { timeout: 60000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'ledger-v2-unknown-kind-browser-'));
    const port = 4421, origin = `http://127.0.0.1:${port}`;
    const proc = spawn(process.execPath, ['server/index.js'], { env: { ...process.env, NODE_ENV: 'test', ABKP_BIND_HOST: '127.0.0.1', PORT: String(port), DEMO_MODE: 'true', DEMO_AUTH_BYPASS: 'true', DATA_DIR: join(dir, 'state') }, stdio: 'pipe' });
    let logs = '';
    proc.stderr.on('data', bytes => { logs += bytes; });
    t.after(async () => { proc.kill(); if (proc.exitCode === null) await new Promise(resolve => proc.once('exit', resolve)); await rm(dir, { recursive: true, force: true }); });
    for (let i = 0; i < 80; i++) {
        try { if ((await fetch(`${origin}/api/health`)).ok) break; } catch {}
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    const versionId = 'lv2_aaaaaaaaaaaa_00000001_1111111111111111';
    const directive = { id: 'fixture-unknown', kind: 'fictional-unmapped-kind', text: '架空の未知 kind 表示テスト。', scope: '架空の範囲', source: 'synthetic fixture', topics: [] };
    const version = { id: versionId, sequence: 1, capturedAt: '2026-02-01T00:00:00.000Z', sourceCommit: 'b'.repeat(40), sourceBlobSha: 'c'.repeat(40), contentSha256: 'd'.repeat(64), sha256: 'e'.repeat(64), directiveCount: 1, bytes: 256 };
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.route('**/api/v2/ledger-versions**', async route => {
        const url = new URL(route.request().url());
        const body = url.pathname.endsWith(`/${versionId}`)
            ? { version, directives: [directive], nextCursor: null }
            : { schemaVersion: 2, latestVersionId: versionId, versions: [{ id: versionId, sequence: 1, capturedAt: version.capturedAt, sourceCommit: version.sourceCommit, directiveCount: 1, bytes: 256, contentSha256: version.contentSha256 }], nextCursor: null };
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    });
    await page.route('**/api/v2/ledger-workspaces**', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ workspace: null }) }));
    const errors = [];
    page.on('pageerror', error => errors.push(String(error)));
    await page.goto(origin);
    await expect(page.getByLabel('台帳の日付', { exact: true })).toHaveValue(versionId);
    await expect(page.getByText('架空の未知 kind 表示テスト。', { exact: true })).toBeVisible();
    await page.locator('.network-result > button').click();
    await expect(page.getByText('未分類 (fictional-unmapped-kind)', { exact: true })).toBeVisible();
    assert.deepEqual(errors, []);
    assert.equal(logs, '');
});

test('local catalog preview defaults to latest, switches versions, and saves correction only in that version workspace', { timeout: 60000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'ledger-local-preview-browser-'));
    const origin = 'http://127.0.0.1:4422';
    const proc = spawn(process.execPath, ['server/index.js'], { env: { ...process.env, NODE_ENV: 'test', ABKP_BIND_HOST: '127.0.0.1', PORT: '4422', DEMO_MODE: 'true', DEMO_AUTH_BYPASS: 'true', DATA_DIR: join(dir, 'state') }, stdio: 'pipe' });
    let logs = '';
    proc.stderr.on('data', bytes => { logs += bytes; });
    t.after(async () => { proc.kill(); if (proc.exitCode === null) await new Promise(resolve => proc.once('exit', resolve)); await rm(dir, { recursive: true, force: true }); });
    for (let i = 0; i < 80; i++) {
        try { if ((await fetch(`${origin}/api/health`)).ok) break; } catch {}
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    const latestId = `localpv_${'b'.repeat(64)}`, historicalId = `localpv_${'a'.repeat(64)}`;
    const latestDirectives = [
        { id: 'fixture-local-latest-a', kind: 'fact', text: 'Synthetic latest source A record.', scope: 'Synthetic scope', source: 'fixture', topics: ['synthetic'], project_id: 'fictional-source-a', sourceProjectId: 'fictional-source-a', sourceProjectAttribution: 'source', unknown_attribute: { kept: true } },
        { id: 'fixture-local-latest-a-compare', kind: 'fact', text: 'Synthetic comparison record for source A.', scope: 'Synthetic scope', source: 'fixture', topics: ['synthetic'], project_id: 'fictional-source-a', sourceProjectId: 'fictional-source-a', sourceProjectAttribution: 'source' },
        { id: 'fixture-local-latest-b', kind: 'fact', text: 'Synthetic latest source B record.', scope: 'Synthetic scope', source: 'fixture', topics: ['synthetic'], project_id: 'fictional-source-b', sourceProjectId: 'fictional-source-b', sourceProjectAttribution: 'source' },
        { id: 'fixture-local-latest-unclassified', kind: 'fact', text: 'Synthetic latest unclassified record.', scope: 'Synthetic scope', source: 'fixture', topics: ['synthetic'], sourceProjectId: null, sourceProjectAttribution: 'unclassified' }
    ];
    const historicalDirectives = [
        { id: 'fixture-local-history-1', kind: 'fictional-kind-preserved', text: 'Synthetic historical record.', scope: 'Synthetic scope', source: 'fixture', topics: ['synthetic'], sourceProjectId: null, sourceProjectAttribution: 'unclassified' },
        { id: 'fixture-local-history-2', kind: 'fact', text: 'Synthetic historical record two.', scope: 'Synthetic scope', source: 'fixture', topics: ['synthetic'], sourceProjectId: null, sourceProjectAttribution: 'unclassified' }
    ];
    const summaries = [
        { id: historicalId, sequence: null, capturedAt: null, captureKind: 'historical', label: '初期データ（2件）', directiveCount: 2, sourceProjectIds: [], unclassifiedCount: 2 },
        { id: latestId, sequence: null, capturedAt: null, capturedDate: '2026-02-03', captureKind: 'dated', label: '2026-02-03（4件）', directiveCount: 4, sourceProjectIds: ['fictional-source-a', 'fictional-source-b'], unclassifiedCount: 1 }
    ];
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const workspaces = [];
    const workspaceReads = [];
    const workspaceWrites = [];
    const adviceCalls = [];
    await page.route('**/api/agent-advice/config', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ enabled: true, methods: [{ id: 'direct', label: '直接比較', description: 'synthetic fixture' }], executionMode: 'serial' }) }));
    await page.route('**/api/agent-advice', async route => {
        const body = route.request().postDataJSON();
        adviceCalls.push(body);
        assert.deepEqual(Object.keys(body).sort(), ['draft', 'directiveId', 'ledgerVersionId', 'method', 'question', 'relatedDirectiveIds', 'sourceProjectId', 'version', 'workspaceId'].sort(), 'local preview uses its strict version-scoped advice shape');
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
            runId: 'synthetic-workspace-advice', method: 'direct', model: 'synthetic-fixture', baseVersion: body.version,
            summary: 'Synthetic workspace comparison proposal.', classification: 'scope_difference',
            proposal: { text: 'Synthetic proposal text for workspace target.', scope: 'Synthetic proposal scope', keywords: ['synthetic'], reason: 'Synthetic proposal reason.' },
            evidence: [], uncertainties: [], checks: [], trace: [], usage: { calls: 1, elapsedMs: 1 }
        }) });
    });
    const state = emptyState();
    const user = demoUsers[0];
    let revision = 0;
    const approvalDirective = (({ id, kind, text, scope, source, topics }) => ({ id, kind, text, scope, source, topics }))(latestDirectives[0]);
    apply(state, user, demoUsers, 'import_directives', { ledger: JSON.stringify({ directives: [approvalDirective] }), consent: true });
    await page.route('**/api/state', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ revision, payload: state, user, users: demoUsers, mode: 'demo' }) }));
    await page.route('**/api/commands', async route => {
        const body = route.request().postDataJSON();
        if (body.revision !== revision) return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'stale revision' }) });
        const id = apply(state, user, demoUsers, body.command, body.payload);
        revision++;
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id }) });
    });
    await page.route('**/api/local-preview/ledger-versions**', async route => {
        const url = new URL(route.request().url());
        const versionId = url.pathname.split('/').at(-1);
        if (versionId === 'ledger-versions') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ schemaVersion: 1, ready: true, latestVersionId: latestId, authorizedSourceProjectIds: ['fictional-source-a', 'fictional-source-b'], versions: summaries, nextCursor: null }) });
        const records = versionId === latestId ? latestDirectives : historicalDirectives;
        const sourceProjectId = url.searchParams.get('sourceProjectId');
        const classification = url.searchParams.get('classification');
        const filtered = records.filter(record => sourceProjectId ? record.sourceProjectId === sourceProjectId
            : classification === 'unclassified' ? record.sourceProjectAttribution === 'unclassified' : true);
        const summary = summaries.find(item => item.id === versionId);
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ version: { ...summary, sha256: 'e'.repeat(64), contentSha256: 'd'.repeat(64), bytes: 300 }, directives: filtered, nextCursor: null }) });
    });
    await page.route('**/api/local-preview/ledger-workspaces**', async route => {
        const request = route.request(), url = new URL(request.url());
        if (request.method() === 'POST') {
            const { sourceVersionId, sourceProjectId, directiveId } = request.postDataJSON();
            const records = sourceVersionId === latestId ? latestDirectives : historicalDirectives;
            let workspace = workspaces.find(item => item.sourceVersionId === sourceVersionId && item.sourceProjectId === sourceProjectId && item.directiveId === directiveId);
            if (!workspace) {
                const directive = records.find(item => item.id === directiveId);
                assert.ok(directive, 'synthetic correction targets one record in the selected version');
                workspace = { id: `fictional-workspace-local-${workspaces.length + 1}`, projectId: 'fictional-internal-project', sourceProjectId, sourceVersionId, directiveId, state: 'draft', entries: records.filter(record => record.sourceProjectId === sourceProjectId).map(record => ({ directiveId: record.id, directive: structuredClone(record), state: 'draft' })), events: [] };
                workspaces.push(workspace);
            }
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ workspaceId: workspace.id, sourceVersionId, state: 'draft', createdAt: '2026-02-04T00:00:00.000Z' }) });
        }
        if (request.method() === 'PUT') {
            workspaceWrites.push({ method: request.method(), path: url.pathname });
            const correction = request.postDataJSON(), workspaceId = url.pathname.split('/')[4], directiveId = url.pathname.split('/').at(-1), workspace = workspaces.find(item => item.id === workspaceId), entry = workspace?.entries.find(item => item.directiveId === directiveId);
            assert.ok(entry, 'the correction path is scoped to the selected workspace record');
            entry.pendingCorrection = { directive: { ...entry.directive, text: correction.text, scope: correction.scope, topics: correction.keywords }, reason: correction.reason, actorId: 'fictional-designer' };
            const card = state.cards.find(item => item.directive.id === directiveId);
            assert.ok(card, 'the synthetic approval task is linked to the selected workspace record');
            apply(state, user, demoUsers, 'correct', { id: card.id, version: card.version, text: correction.text, scope: correction.scope, keywords: correction.keywords, reason: correction.reason });
            entry.approvalCardId = card.id;
            revision++;
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ workspaceId: workspace.id, sourceVersionId: workspace.sourceVersionId, directiveId, state: 'draft', pendingCorrection: entry.pendingCorrection, cardId: card.id }) });
        }
        const sourceVersionId = url.searchParams.get('sourceVersionId'), sourceProjectId = url.searchParams.get('sourceProjectId'), directiveId = url.searchParams.get('directiveId');
        workspaceReads.push({ sourceVersionId, sourceProjectId, directiveId });
        if (sourceProjectId || directiveId) assert.ok(sourceVersionId && sourceProjectId && directiveId, 'scoped workspace reload requires version, project, and directive IDs');
        const workspace = workspaces.find(item => item.sourceVersionId === sourceVersionId && (!sourceProjectId || item.sourceProjectId === sourceProjectId) && (!directiveId || item.directiveId === directiveId));
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ workspace: workspace || null }) });
    });
    await page.goto(origin);
    const versionSelect = page.getByLabel('台帳の日付', { exact: true });
    await expect(versionSelect).toHaveValue(latestId);
    await expect(page.getByText('Synthetic latest source A record.', { exact: true })).toBeVisible();
    await page.getByLabel('fixture-local-latest-a を比較に追加', { exact: true }).check();
    await page.getByLabel('fixture-local-latest-a-compare を比較に追加', { exact: true }).check();
    await page.getByRole('button', { name: '食い違いを比較', exact: true }).click();
    const sourceComparison = page.getByRole('region', { name: '知識の比較', exact: true });
    await sourceComparison.getByRole('button', { name: 'この知識の修正案を作成', exact: true }).first().click();
    const workspaceConfirmation = page.getByRole('region', { name: '修正作業コピーの確認', exact: true });
    await expect(workspaceConfirmation).toBeVisible();
    await expect(workspaceConfirmation).toContainText('fixture-local-latest-a');
    await expect(workspaceConfirmation).toContainText('原本は変更されません');
    await expect(workspaceConfirmation.getByRole('button', { name: '確認して修正フォームを開く', exact: true })).toBeDisabled();
    await expect(sourceComparison.getByRole('button', { name: '保存して承認タスクを開く', exact: true })).toHaveCount(0);
    assert.equal(workspaces.length, 0, 'the read-only guide does not create a workspace');
    assert.deepEqual(workspaceWrites, [], 'source comparison cannot save before workspace confirmation');
    await page.getByLabel('この指示の修正作業コピーを作成または再利用することを確認しました。').check();
    await page.getByRole('button', { name: '確認して修正フォームを開く', exact: true }).click();
    await expect(page.getByText('作業コピーを編集中', { exact: true })).toBeVisible();
    await expect(page.locator('.correction-form')).toBeVisible();
    await expect(page.getByLabel('修正後の指示')).toHaveValue('Synthetic latest source A record.');
    assert.deepEqual(adviceCalls, []);
    await page.getByLabel('特に確認したいこと（任意）').fill('synthetic user question');
    await page.getByRole('button', { name: 'AI参考案を作成', exact: true }).click();
    await page.getByRole('button', { name: '直接比較の詳細・変更案を見る', exact: true }).click();
    await expect(page.getByRole('button', { name: 'この案を入力欄に反映', exact: true })).toBeEnabled();
    const workspaceContext = adviceCalls[0];
    assert.equal(workspaceContext.ledgerVersionId, latestId);
    assert.equal(workspaceContext.sourceProjectId, 'fictional-source-a');
    assert.equal(workspaceContext.directiveId, 'fixture-local-latest-a');
    assert.deepEqual(workspaceContext.relatedDirectiveIds, ['fixture-local-latest-a-compare']);
    assert.equal(workspaceContext.workspaceId, 'fictional-workspace-local-1');
    assert.equal(workspaceContext.question, 'synthetic user question');
    const beforeAdopt = revision;
    await page.getByRole('button', { name: 'この案を入力欄に反映', exact: true }).click();
    await expect(page.getByLabel('修正後の指示')).toHaveValue('Synthetic proposal text for workspace target.');
    await expect(page.getByLabel('適用範囲')).toHaveValue('Synthetic proposal scope');
    await expect(page.getByRole('textbox', { name: 'キーワード', exact: true })).toHaveValue('synthetic');
    await expect(page.getByLabel('修正理由')).toHaveValue('Synthetic proposal reason.\n\n[AI参考案：直接比較 / 設定済みモデル / synthetic-workspace-advice]');
    assert.equal(revision, beforeAdopt, 'adopting a proposal only changes form values');
    await page.getByLabel('修正後の指示').fill('Synthetic correction saved only to the selected latest workspace.');
    await page.getByLabel('適用範囲').fill('Synthetic correction scope');
    await page.getByLabel('修正理由').fill('Synthetic version isolation browser test.');
    await expect(page.getByRole('button', { name: '保存して承認タスクを開く', exact: true })).toBeEnabled();
    await expect(page.locator('.detail-title')).toHaveCount(0);
    await expect(page.locator('.approval-setup')).toHaveCount(0);
    await page.getByRole('button', { name: '保存して承認タスクを開く', exact: true }).click();
    await expect(page.getByRole('heading', { name: '承認経路を設定して申請', exact: true })).toBeVisible();
    await expect(page.locator('.detail-title')).toContainText('Synthetic latest source A record.');
    await expect(page.locator('.approval-setup')).toContainText('修正案を保存しました。次に担当者を選択');
    await expect(page.locator('.correction-preview')).toContainText('Synthetic correction saved only to the selected latest workspace.');
    assert.equal(state.cards[0].directive.text, 'Synthetic latest source A record.', 'opening the approval task preserves the original directive');
    assert.equal(state.cards[0].pendingCorrection.directive.text, 'Synthetic correction saved only to the selected latest workspace.');
    await expect(page.getByRole('button', { name: '申請', exact: true })).toBeEnabled();
    assert.equal(state.cards[0].status, 'draft', 'opening the approval task does not submit or approve the correction');
    const latestWorkspace = workspaces.find(item => item.sourceVersionId === latestId);
    assert.equal(latestWorkspace.entries.length, 2, 'a correction workspace contains only its selected source project records');
    assert.equal(latestWorkspace.directiveId, 'fixture-local-latest-a');
    assert.equal(latestWorkspace.entries[0].directive.text, latestDirectives[0].text, 'saving a correction leaves the source record unchanged');
    assert.equal(latestWorkspace.entries[0].pendingCorrection.directive.text, 'Synthetic correction saved only to the selected latest workspace.');
    assert.equal(latestDirectives[2].text, 'Synthetic latest source B record.', 'a correction for one record does not affect another source project');
    assert.deepEqual(workspaceReads.at(-1), { sourceVersionId: latestId, sourceProjectId: 'fictional-source-a', directiveId: 'fixture-local-latest-a' }, 'saving refreshes only the scoped latest-version correction workspace');
    await page.getByRole('navigation').getByRole('button', { name: '知識ネットワーク', exact: true }).click();
    await expect(versionSelect).toHaveValue(latestId);
    const sourceFilter = page.getByLabel('来源项目分类', { exact: true });
    await sourceFilter.selectOption('source:fictional-source-a');
    await expect(page.getByText('Synthetic latest source A record.', { exact: true })).toBeVisible();
    await expect(page.getByText('Synthetic latest source B record.', { exact: true })).toHaveCount(0);
    await versionSelect.selectOption(historicalId);
    await expect(versionSelect).toHaveValue(historicalId);
    assert.ok((await versionSelect.locator('option:checked').textContent()).includes('初期データ（2件）'));
    await expect(page.getByText('Synthetic historical record.', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '修正案を作成', exact: true })).toHaveCount(0);
    assert.notEqual(latestWorkspace.sourceVersionId, historicalId, 'switching versions does not carry the latest workspace correction into history');
    assert.equal(workspaces.some(item => item.sourceVersionId === historicalId), false, 'switching versions does not create a correction workspace implicitly');
    assert.equal(logs, '');
});
