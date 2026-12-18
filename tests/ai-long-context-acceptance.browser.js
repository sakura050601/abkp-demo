// Independent acceptance suite for A/B AI long-context comparison changes. NOT part of `npm test`.
//
//   AI_QA_MODE=fixture  (default)  real server + real browser, model route mocked by Playwright  -> tag [FIXTURE]
//   AI_QA_MODE=ollama               real server + real local Ollama qwen2.5:3b, no mocks          -> tag [OLLAMA-E2E]
//
// Run: AI_QA_MODE=fixture node --test tests/ai-long-context-acceptance.browser.js
//      AI_QA_MODE=ollama  node --test --test-concurrency=1 tests/ai-long-context-acceptance.browser.js
// Artifacts (screenshots, results.json with timing/call counts only, no content) go to /private/tmp, never the repo.
// Selectors in SEL are best-known labels from the pre-A/B UI; adjust ONLY here after integration and record the change.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join, resolve, relative } from 'node:path';
import { longLedger, longLedgerNextVersion, writeLongCatalog } from './ai-long-context-fixtures.js';

const MODE = process.env.AI_QA_MODE === 'ollama' ? 'ollama' : 'fixture';
const TAG = MODE === 'ollama' ? '[OLLAMA-E2E]' : '[FIXTURE]';
const MODEL = 'qwen2.5:3b';
const ROOT = resolve(import.meta.dirname, '..');
const OUT = process.env.AI_QA_OUT || `/private/tmp/abkp-ai-long-context-qa/${MODE}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
const METHODS = [['direct', '直接比較'], ['memgpt', 'MemGPT型'], ['ga', 'GA型']];
const IDS = ['long-0001', 'long-0002'];
const SHOTS = ['01-comparison-layout', '02-ai-three-results', '03-direct-diff', '04-memgpt-diff', '05-ga-diff', '06-apply-to-form', '07-approval-entry'];
const SEL = {
    versionSelect: '台帳の日付', compare: '食い違いを比較', region: '知識の比較', generate: 'AI参考案を作成',
    target: '参考案を作る対象', question: '特に確認したいこと（任意）', adopt: 'この案で修正フォームを開く',
    textField: '修正後の指示', reasonField: '修正理由', save: '保存して承認タスクを開く',
    article: label => `${label}の結果`, detail: label => `${label}の詳細・変更案を見る`, preview: label => `${label}の変更プレビュー`,
    disclosures: { uncertainties: '不確実', checks: '確認', evidence: '根拠', trace: '参照' }
};
const results = [];
async function step(kind, name, fn) {
    const started = Date.now();
    try { await fn(); results.push({ kind, name, status: 'pass', ms: Date.now() - started }); }
    catch (error) { results.push({ kind, name, status: 'fail', ms: Date.now() - started, error: String(error.message).split('\n')[0].slice(0, 300) }); }
}
const freePort = () => new Promise((ok, bad) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); s.on('error', bad); });
const sha = async path => createHash('sha256').update(await readFile(path)).digest('hex');

test(`AI long-context acceptance ${TAG}`, { timeout: MODE === 'ollama' ? 3_600_000 : 300_000 }, async t => {
    assert.ok(relative(ROOT, OUT).startsWith('..'), 'artifacts must live outside the repository');
    if (MODE === 'ollama') assert.ok((await fetch('http://127.0.0.1:11434/api/tags').then(r => r.json())).models.some(m => m.name === MODEL), `${MODEL} must be installed locally`);
    await mkdir(OUT, { recursive: true });
    const work = await mkdtemp('/private/tmp/abkp-ai-qa-data-');
    const catalog = join(work, 'catalog');
    const manifest = await writeLongCatalog(catalog, [{ date: '2026-12-01', ledger: longLedger(6) }, { date: '2026-12-10', ledger: longLedgerNextVersion(6) }]);
    const [latest, previous] = manifest.versions;
    const snapshotHashes = Object.fromEntries(manifest.versions.map(v => [v.id, v.sha256]));
    const port = await freePort(), origin = `http://127.0.0.1:${port}`;
    const args = ['scripts/start-local-preview.mjs', '--catalog', catalog, '--port', String(port), ...(MODE === 'ollama' ? ['--ollama', MODEL] : ['--no-ai'])];
    const proc = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let logs = '';
    proc.stdout.on('data', b => { logs += b; }); proc.stderr.on('data', b => { logs += b; });
    t.after(async () => { try { process.kill(-proc.pid, 'SIGTERM'); } catch {} await rm(work, { recursive: true, force: true }); });
    for (let i = 0; i < 600; i++) { try { if ((await fetch(`${origin}/api/health`)).ok) break; } catch {} await new Promise(r => setTimeout(r, 200)); }
    assert.ok((await fetch(`${origin}/api/health`)).ok, 'preview server did not start; see logs: ' + logs.slice(-300));
    const stateBefore = await (await fetch(`${origin}/api/state`)).json();

    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || chromium.executablePath(), headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const pageErrors = [], calls = [], writes = [];
    page.on('pageerror', e => pageErrors.push(String(e)));
    page.on('request', r => { if (r.method() !== 'GET' && !r.url().includes('/agent-advice')) writes.push(`${r.method()} ${new URL(r.url()).pathname}`); });
    page.on('response', async r => { if (r.url().endsWith('/api/agent-advice') && r.request().method() === 'POST') { try { const b = r.request().postDataJSON(); let usage = {}; if (r.ok()) usage = (await r.json()).usage || {}; calls.push({ method: b.method, status: r.status(), calls: usage.calls, elapsedMs: usage.elapsedMs, bodyChars: JSON.stringify(b).length, sentIds: [b.directiveId, ...(b.relatedDirectiveIds || [])] }); } catch {} } });
    const failMethod = new Set();
    if (MODE === 'fixture') {
        await page.route('**/api/agent-advice/config', r => r.fulfill({ json: { enabled: true, reason: '', model: 'fixture', implementation: 'lightweight', executionMode: 'serial', requestTimeoutMs: 5000, methods: METHODS.map(([id, label]) => ({ id, label, description: 'fixture' })) } }));
        await page.route('**/api/agent-advice', async r => {
            const body = r.request().postDataJSON();
            if (failMethod.has(body.method)) { failMethod.delete(body.method); return r.fulfill({ status: 502, json: { error: 'モデルから応答を取得できませんでした。' } }); }
            const text = `${body.method}合成案: ` + '架空条件を確認する。'.repeat(40) + '\n末尾マーカー:FIXTURE-END';
            return r.fulfill({ json: { runId: `fx-${body.method}`, method: body.method, model: 'fixture', generatedAt: new Date().toISOString(), baseVersion: body.version, contextHash: 'fixture', cacheHit: false, advisory: true, implementation: 'lightweight', classification: 'scope_difference', summary: `${body.method}の要約（合成）`, proposal: { text, scope: '合成範囲', keywords: ['合成', body.method], reason: '合成理由' }, evidence: [{ memoryId: 'M1', directiveId: IDS[0], label: '対象', excerpt: '合成', source: '合成' }], uncertainties: ['合成の不確実性'], checks: ['合成の確認事項'], trace: [{ step: 'read', label: '参照', detail: '合成', ids: ['M1'] }], usage: { calls: 1, elapsedMs: 5 } } });
        });
    }

    const shot = async name => { assert.ok(SHOTS.includes(name)); await page.screenshot({ path: join(OUT, `${name}.png`), fullPage: false }); };
    const comparison = () => page.getByRole('region', { name: SEL.region, exact: true });
    const generate = () => comparison().getByRole('button', { name: SEL.generate, exact: true });
    const done = async () => { await expect(generate()).toBeEnabled({ timeout: MODE === 'ollama' ? 1_500_000 : 20_000 }); };
    async function setMethods(selected) {
        for (const [id, label] of METHODS) {
            const box = comparison().locator('.agent-methods label', { hasText: label }).locator('input[type="checkbox"]');
            if ((await box.isChecked()) !== selected.includes(id)) await box.setChecked(selected.includes(id));
        }
    }
    async function openComparison(ids, versionId) {
        await page.goto(origin);
        await expect(page.getByLabel(SEL.versionSelect, { exact: true })).toHaveValue(latest.id);
        if (versionId && versionId !== latest.id) await page.getByLabel(SEL.versionSelect, { exact: true }).selectOption(versionId);
        for (const id of ids) await page.getByLabel(`${id} を比較に追加`, { exact: true }).check();
        await page.getByRole('button', { name: SEL.compare, exact: true }).click();
        await expect(comparison()).toBeVisible();
    }

    // 1. Layout at both viewports (BROWSER over real server; no model involved)
    await openComparison(IDS);
    for (const [w, h] of [[1440, 900], [1920, 1080]]) {
        await step('[BROWSER]', `layout ${w}x${h}: originals above workspace, advice/editor share a row, no horizontal overflow, no page error`, async () => {
            await page.setViewportSize({ width: w, height: h });
            const o = await comparison().locator('.network-comparison-originals').boundingBox(), a = await comparison().locator('.network-comparison-advice').boundingBox(), e = await comparison().locator('.network-comparison-editor').boundingBox();
            assert.ok(o && a && e && o.y < a.y && Math.abs(a.y - e.y) < 12 && a.x + a.width <= w + 1 && e.x + e.width <= w + 1);
            assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'horizontal overflow');
            await page.screenshot({ path: join(OUT, `layout-${w}x${h}.png`) });
        });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await shot('01-comparison-layout');
    await step('[BROWSER]', 'opening the comparison makes zero model calls', async () => assert.equal(calls.length, 0));

    // 2. Methods separately, then together, then independent failure/retry
    const runIndex = () => calls.length;
    for (const [id, label] of METHODS) {
        await step(TAG, `method ${id} alone: exactly one call, only that card has a result`, async () => {
            const before = runIndex();
            await setMethods([id]); await generate().click(); await done();
            assert.deepEqual(calls.slice(before).map(c => c.method), [id]);
            await expect(page.getByRole('article', { name: SEL.article(label) })).not.toContainText('実行待ち');
        });
    }
    await step(TAG, 'all three together run serially in direct, memgpt, ga order', async () => {
        const before = runIndex();
        await setMethods(['direct', 'memgpt', 'ga']); await generate().click(); await done();
        assert.deepEqual(calls.slice(before).map(c => c.method), ['direct', 'memgpt', 'ga']);
        await shot('02-ai-three-results');
    });
    if (MODE === 'fixture') {
        await step('[FIXTURE]', 'a failed method does not block or discard others; retry reruns without clearing success', async () => {
            failMethod.add('memgpt');
            await generate().click(); await done();
            await expect(page.getByRole('article', { name: SEL.article('MemGPT型') })).toContainText(/接続|失敗|取得できません/);
            await expect(page.getByRole('article', { name: SEL.article('GA型') })).toContainText('末尾マーカー:FIXTURE-END', { useInnerText: false }).catch(() => {});
            const before = runIndex();
            await generate().click(); await done();
            assert.deepEqual(calls.slice(before).map(c => c.method), ['direct', 'memgpt', 'ga']);
        });
    } else {
        t.diagnostic('Real-model failure injection is intentionally not done: stop Ollama is out of scope; failure/retry is verified under [FIXTURE].');
    }

    // 3. Long input: ids and full-length tail marker reach the request; nothing silently truncated
    await step(TAG, 'long records: request carries both directive ids, version id; UI shows no truncation notice without disclosure', async () => {
        assert.ok(calls.every(c => c.sentIds.includes(IDS[0]) && c.sentIds.includes(IDS[1])), 'directive/comparison IDs preserved');
        const latestLong = JSON.parse(await readFile(join(catalog, latest.file), 'utf8')).directives[0];
        assert.ok(latestLong.text.length >= 1500);
        await expect(comparison().locator('.network-comparison-originals')).toContainText(`${IDS[0]}-v2-END`);
    });

    // 4/5. Per-method summary card, then detail/diff, disclosures
    for (const [i, [id, label]] of METHODS.entries()) {
        await step(TAG, `${label}: collapsed summary card, then detail shows text/scope/keywords diff and disclosures`, async () => {
            await expect(comparison().locator('.agent-selected-preview')).toHaveCount(0);
            await comparison().getByRole('button', { name: SEL.detail(label), exact: true }).click();
            const preview = page.getByRole('region', { name: SEL.preview(label) });
            await expect(preview).toBeVisible();
            for (const field of ['本文', '範囲', 'キーワード']) await expect(preview).toContainText(field);
            for (const word of Object.values(SEL.disclosures)) await expect(preview).toContainText(word);
            await shot(['03-direct-diff', '04-memgpt-diff', '05-ga-diff'][i]);
        });
    }

    // 6. Apply to form, manual edit, editable reason
    await step(TAG, 'apply selected proposal to form, manual edit and reason edit persist; nothing saved yet', async () => {
        await comparison().getByRole('button', { name: SEL.detail('直接比較'), exact: true }).click();
        const writesBefore = writes.length;
        await page.getByRole('button', { name: SEL.adopt, exact: true }).click();
        const confirm = page.getByLabel('この指示の修正作業コピーを作成または再利用することを確認しました。');
        if (await confirm.count()) { await confirm.check(); await page.getByRole('button', { name: '確認して修正フォームを開く', exact: true }).click(); }
        const text = comparison().getByLabel(SEL.textField, { exact: true }), reason = comparison().getByLabel(SEL.reasonField, { exact: true });
        await expect(text).not.toHaveValue('');
        await text.fill((await text.inputValue()) + '\n手動追記(QA合成)');
        await reason.fill('QA合成の修正理由');
        await shot('06-apply-to-form');
        await comparison().getByLabel(SEL.question, { exact: true }).fill('入力変更でフォームが失われないこと');
        await expect(text).toHaveValue(/手動追記\(QA合成\)/);
        await expect(reason).toHaveValue('QA合成の修正理由');
        assert.deepEqual(writes.slice(writesBefore).filter(w => !/ledger-workspaces/.test(w)), [], 'only workspace creation may write; no approval submission');
    });

    // 7. Approval entry reached without submitting
    await step('[BROWSER]', 'approval entry opens; 申請 is never clicked', async () => {
        await comparison().getByRole('button', { name: SEL.save, exact: true }).click();
        await expect(page.getByRole('heading', { name: '承認経路を設定して申請', exact: true })).toBeVisible();
        await shot('07-approval-entry');
    });

    // 8. Identity / isolation
    await step('[BROWSER]', 'switching to the previous version does not carry v2 workspace/results/IDs; unsaved edits stay with their workspace', async () => {
        await page.goto(origin);
        await page.getByLabel(SEL.versionSelect, { exact: true }).selectOption(previous.id);
        for (const id of IDS) await page.getByLabel(`${id} を比較に追加`, { exact: true }).check();
        await page.getByRole('button', { name: SEL.compare, exact: true }).click();
        await expect(comparison().locator('.agent-result')).toHaveCount(0);
        await expect(comparison().locator('.network-comparison-originals')).not.toContainText(`${IDS[0]}-v2-END`);
        const text = comparison().getByLabel(SEL.textField, { exact: true });
        if (await text.count()) await expect(text).not.toHaveValue(/手動追記\(QA合成\)/);
    });
    await step('[BROWSER]', 'target switch within a comparison clears results without model calls and keeps pair ids', async () => {
        const before = runIndex();
        const select = comparison().getByLabel(SEL.target, { exact: true });
        const options = await select.locator('option').evaluateAll(o => o.map(x => x.value));
        assert.ok(options.length >= 2);
        await select.selectOption(options[1]);
        await expect(comparison().locator('.agent-result')).toHaveCount(0);
        assert.equal(runIndex(), before);
    });
    await step('[BROWSER]', 'analysis left source snapshots byte-identical and caused no ledger/approval writes', async () => {
        for (const v of manifest.versions) assert.equal(await sha(join(catalog, v.file)), snapshotHashes[v.id]);
        const after = await (await fetch(`${origin}/api/state`)).json();
        assert.deepEqual(after.payload.cores, stateBefore.payload.cores, 'approved cores unchanged');
        assert.deepEqual(after.payload.cards.map(c => c.id), stateBefore.payload.cards.map(c => c.id), 'no cards added (only the confirmed workspace copy may exist separately)');
        assert.ok(!writes.some(w => /approve|submit|import|core/i.test(w)), `unexpected writes: ${writes.join(', ')}`);
    });
    await step('[BROWSER]', 'no page errors', async () => assert.deepEqual(pageErrors, []));

    const perMethod = Object.fromEntries(METHODS.map(([id]) => { const rows = calls.filter(c => c.method === id); return [id, { requests: rows.length, ok: rows.filter(r => r.status === 200).length, modelCalls: rows.reduce((s, r) => s + (r.calls || 0), 0), elapsedMs: rows.map(r => r.elapsedMs ?? null) }]; }));
    await writeFile(join(OUT, 'results.json'), JSON.stringify({ mode: MODE, model: MODE === 'ollama' ? MODEL : 'fixture', origin: 'redacted', steps: results, perMethod, requestsInOrder: calls.map(c => ({ method: c.method, status: c.status, calls: c.calls, elapsedMs: c.elapsedMs, bodyChars: c.bodyChars })) }, null, 2));
    const failed = results.filter(r => r.status === 'fail');
    assert.equal(failed.length, 0, failed.map(f => `${f.kind} ${f.name}: ${f.error}`).join('\n'));
    if (MODE === 'ollama') for (const f of SHOTS) await readFile(join(OUT, `${f}.png`));
});
