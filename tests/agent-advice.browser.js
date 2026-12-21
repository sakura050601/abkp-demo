import test from "node:test";
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { emptyState, apply, demoUsers } from "../shared/domain.js";

test("compact comparison UI serializes methods, cancels queued work, and preserves explicit approval", { timeout: 60000 }, async (t) => {
  let nextPause = null;
  const pauses = [];
  function pauseNextMethod(method) {
    let resume, finished;
    const gate = {
      method, cancelled: false,
      resumed: new Promise(resolve => { resume = resolve; }),
      settled: new Promise(resolve => { finished = resolve; }),
      resume: () => resume(), finish: () => finished(),
    };
    pauses.push(gate);
    nextPause = gate;
    return gate;
  }
  t.after(() => { for (const gate of pauses) gate.resume(); });
  const dir = await mkdtemp(join(tmpdir(), "abkp-agent-ui-"));
  const state = emptyState();
  const target = { id: "dir-0001", kind: "require", text: "組付け前に**隙間**を確認する。dir-0002と食い違いがあるため条件を確認する。", scope: "組付け", source: "テスト資料 A", topics: ["隙間", "確認"] };
  const proposedDirect = "組付け前に、対象部品の隙間を確認する。dir-0002 との食い違いは、適用する部品と作業場面を確認するまで保留する。";
  apply(state, demoUsers[0], demoUsers, "import_directives", { ledger: JSON.stringify({ directives: [target, { ...target, id: "dir-0002", text: "保守作業では工具の操作空間を確認する。", source: "テスト資料 B" }] }), consent: true });
  await writeFile(join(dir, "state.json"), JSON.stringify({ revision: 0, payload: state }));
  const port = 4429, origin = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ["server/index.js"], { env: { ...process.env, NODE_ENV: "test", ABKP_BIND_HOST: "127.0.0.1", PORT: String(port), DEMO_MODE: "true", DEMO_AUTH_BYPASS: "true", DATA_DIR: dir }, stdio: "pipe" });
  let logs = "";
  proc.stderr.on("data", (value) => { logs += value; });
  t.after(async () => { proc.kill(); if (proc.exitCode === null) await new Promise((resolve) => proc.once("exit", resolve)); await rm(dir, { recursive: true, force: true }); });
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${origin}/api/health`)).ok) break; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium", headless: true, args: ["--no-sandbox"] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  let enabled = true;
  let memgptUnavailable = true;
  let forcedFailure = "モデルから応答を取得できませんでした。";
  const calls = [];
  await page.route("**/api/agent-advice/config", (route) => route.fulfill({ json: { enabled, reason: enabled ? "" : "AIモデルが未設定です。", model: "test-fixture", implementation: "lightweight", executionMode: "serial", requestTimeoutMs: 305000, methods: [{ id: "direct", label: "直接比較", description: "関連知識を参照" }, { id: "memgpt", label: "MemGPT型", description: "必要な履歴を追加参照" }, { id: "ga", label: "GA型", description: "記録を振り返る" }] } }));
  await page.route("**/api/agent-advice", async (route) => {
    const body = route.request().postDataJSON();
    assert.deepEqual(Object.keys(body).sort(), ["cardId", "draft", "method", "question", "relatedCardIds", "version"].sort(), "non-local legacy advice keeps its established request payload");
    calls.push(body);
    if (nextPause?.method === body.method) {
      const gate = nextPause;
      nextPause = null;
      await gate.resumed;
      if (gate.cancelled) {
        try { await route.abort('aborted'); } catch {}
        finally { gate.finish(); }
        return;
      }
      gate.finish();
    }
    if (body.method === "memgpt" && memgptUnavailable) return route.fulfill({ status: 502, json: { error: forcedFailure } });
    return route.fulfill({ json: {
      runId: `test-${body.method}-${calls.length}`, method: body.method, model: "test-fixture", generatedAt: new Date().toISOString(), baseVersion: body.version, contextHash: "fixture", cacheHit: false, advisory: true, implementation: "lightweight", classification: "scope_difference",
      summary: body.method === "ga" ? "作業場面を分ける案です（テスト応答）。" : body.method === "memgpt" ? "過去の確認内容を参照し、条件を追記する案です（テスト応答）。" : "対象条件を追記する案です（テスト応答）。",
      proposal: { text: body.method === "ga" ? "組付け時は隙間を確認し、保守時は工具の操作空間を確認する。dir-0002 との食い違いは、対象の作業場面を確認するまで保留する。" : proposedDirect, scope: "対象部品の組付け", keywords: ["隙間", "組付け"], reason: "適用条件の違いを明示するため（テスト用）。" },
      evidence: [{ memoryId: "M1", cardId: body.cardId, directiveId: target.id, label: "対象知識", excerpt: target.text, source: target.source, status: "draft", version: body.version }],
      uncertainties: ["必要寸法は原資料で確認する。"], checks: ["適用する部品と作業場面を確認する。"], trace: [{ step: "read", label: "関連資料を参照", detail: "固定したテスト応答です。", ids: ["M1"] }], usage: { calls: 1, elapsedMs: 20 },
    } });
  });
  const getState = async () => (await (await fetch(`${origin}/api/state`)).json());
  await page.goto(origin);
  await page.getByRole("navigation").getByRole("button", { name: "知識ネットワーク", exact: true }).click();
  await page.getByLabel("dir-0001 を比較に追加", { exact: true }).check();
  await page.getByLabel("dir-0002 を比較に追加", { exact: true }).check();
  await page.getByRole("button", { name: "食い違いを比較", exact: true }).click();
  const comparison = page.getByRole("region", { name: "知識の比較", exact: true });
  await expect(comparison).toBeVisible();
  await expect(comparison.getByRole("heading", { name: "AI参考案", exact: true })).toBeVisible();
  const generate = page.getByRole("button", { name: "AI参考案を作成", exact: true });
  await expect(generate).toBeEnabled();
  await expect(comparison.locator('.agent-connection-status')).toHaveText('接続設定済み');
  const originals = await comparison.locator('.network-comparison-originals').boundingBox();
  const advice = await comparison.locator('.network-comparison-advice').boundingBox();
  const editor = await comparison.locator('.network-comparison-editor').boundingBox();
  const desktopTracks = await comparison.locator('.network-comparison-workspace').evaluate(element => getComputedStyle(element).gridTemplateColumns.trim().split(/\s+/).length);
  assert.ok(originals && advice && editor && originals.y < advice.y, 'the two original ledger texts must precede the workspace');
  assert.equal(desktopTracks, 2, 'a 1440px desktop viewport gives AI advice and the correction form separate grid columns');
  assert.ok(advice && editor && Math.abs(advice.y - editor.y) < 12 && advice.x + advice.width <= editor.x, 'AI advice and the editable correction form share a desktop two-column workspace');
  await expect(comparison.locator('.network-original-text strong')).toHaveText('隙間');
  await expect(comparison.locator('.agent-result')).toHaveCount(0);
  await expect(comparison.getByLabel('特に確認したいこと（任意）', { exact: true })).toBeVisible();
  await expect(comparison.locator('.agent-methods input[type="checkbox"]:checked')).toHaveCount(3);
  await expect(comparison.locator('.agent-methods input[type="checkbox"]')).toHaveCount(3);
  await expect(comparison.locator('.agent-methods input[type="checkbox"]').first()).toBeVisible();
  await comparison.locator('.agent-methods input[type="checkbox"]').nth(1).uncheck();
  await expect(comparison.locator('.agent-methods input[type="checkbox"]:checked')).toHaveCount(2);
  await comparison.locator('.agent-methods input[type="checkbox"]').nth(1).check();
  await expect(comparison.locator('.agent-methods input[type="checkbox"]:checked')).toHaveCount(3);
  await expect(comparison.locator(".correction-form")).toBeVisible();
  await page.getByLabel('修正後の指示', { exact: true }).fill('未保存の人手編集 dir-0001');
  assert.equal(calls.length, 0, "opening pair comparison must not invoke an LLM");
  const firstMethod = pauseNextMethod('direct');
  await generate.click();
  await expect(page.getByRole("article", { name: "直接比較の結果" })).toContainText("作成中…");
  await expect(page.getByRole("article", { name: "MemGPT型の結果" })).toContainText("実行待ち");
  await expect(page.getByRole("article", { name: "GA型の結果" })).toContainText("実行待ち");
  await expect.poll(() => calls.map(body => body.method)).toEqual(['direct']);
  firstMethod.resume();
  await expect(generate).toBeEnabled();
  assert.deepEqual(calls.map((body) => body.method), ["direct", "memgpt", "ga"], "each method starts after its predecessor, including after a failed method");
  await expect(page.getByRole("article", { name: "MemGPT型の結果" })).toContainText("モデルに接続できません");
  await expect(page.getByRole("article", { name: "直接比較の結果" })).toContainText("対象条件を追記する案です");
  await expect(page.getByRole("article", { name: "GA型の結果" })).toContainText("作業場面を分ける案です");
  assert.equal(await comparison.locator('.agent-result').count(), 3, 'each method has its own compact summary card');
  await expect(comparison.locator('.agent-selected-preview')).toHaveCount(0);
  const directCard = comparison.getByRole("button", { name: "直接比較の詳細・変更案を見る", exact: true });
  const callsBeforeCardSelection = calls.length;
  await comparison.getByRole('article', { name: 'GA型の結果' }).locator('.agent-result-summary').click();
  await expect(comparison.locator('.agent-selected-preview')).toContainText("保守時は工具の操作空間を確認する。");
  await directCard.focus();
  await page.keyboard.press('Enter');
  await expect(comparison.locator('.agent-selected-preview')).toContainText(proposedDirect);
  await comparison.getByRole("button", { name: "GA型の詳細・変更案を見る", exact: true }).focus();
  await page.keyboard.press(' ');
  await expect(comparison.locator('.agent-selected-preview')).toContainText("保守時は工具の操作空間を確認する。");
  assert.equal(calls.length, callsBeforeCardSelection, 'pointer and keyboard card selection only changes the preview and does not request another result');
  await expect(comparison.locator(".correction-form")).toBeVisible();
  assert.equal((await getState()).revision, 0);
  const [firstCard, secondCard] = (await getState()).payload.cards;
  assert.ok(calls.every((body) => body.cardId === firstCard.id && body.relatedCardIds.length === 1 && body.relatedCardIds[0] === secondCard.id), 'legacy requests preserve target and comparison card IDs');
  await comparison.getByLabel('参考案を作る対象', { exact: true }).selectOption(secondCard.id);
  await expect(comparison.getByRole("button", { name: "直接比較の詳細・変更案を見る", exact: true })).toHaveCount(0);
  await expect(comparison.locator('.agent-result')).toHaveCount(0);
  await expect(generate).toBeEnabled();
  assert.equal(calls.length, 3, "switching the target must clear results without invoking an LLM");
  await comparison.getByLabel('参考案を作る対象', { exact: true }).selectOption(firstCard.id);
  await expect(page.getByLabel('修正後の指示', { exact: true })).toHaveValue('未保存の人手編集 dir-0001');
  await expect(generate).toBeEnabled();
  await generate.click();
  await expect(generate).toBeEnabled();
  assert.equal(calls.length, 6);
  await page.getByRole("button", { name: "GA型の詳細・変更案を見る", exact: true }).click();
  const selectedPreview = page.getByRole("region", { name: "GA型の変更プレビュー" });
  await expect(selectedPreview).toContainText("保守時は工具の操作空間を確認する。");
  await expect(selectedPreview).toContainText('適用範囲');
  await expect(selectedPreview).toContainText('キーワード');
  await expect(selectedPreview.locator('details.agent-review-details')).toBeVisible();
  await expect(selectedPreview.locator('details.agent-evidence')).toBeVisible();
  await expect(selectedPreview.locator('details.agent-trace')).toBeVisible();
  await page.getByRole("button", { name: "直接比較の詳細・変更案を見る", exact: true }).click();
  const adopt = page.getByRole("button", { name: "この案で修正フォームを開く", exact: true });
  await expect(adopt).toBeEnabled();
  await page.getByLabel("特に確認したいこと（任意）", { exact: true }).fill("寸法を推測せず条件を確認する");
  await expect(adopt).toBeDisabled();
  await expect(page.getByText("入力や比較対象が変わりました。現在の入力で再生成すると、参考案を反映できます。", { exact: true })).toBeVisible();
  memgptUnavailable = false;
  const retainedDirect = pauseNextMethod('direct');
  await generate.click();
  await expect(page.getByRole("article", { name: "直接比較の結果" })).toContainText("作成中…");
  await expect(page.getByRole("article", { name: "直接比較の結果" })).toContainText("前回の成功結果を保持中：対象条件を追記する案です");
  await expect(page.getByRole("article", { name: "直接比較の結果" })).toContainText(/秒/);
  retainedDirect.resume();
  await expect(generate).toBeEnabled();
  await expect(comparison.locator('.agent-selected-preview')).toHaveCount(0);
  await page.getByRole("button", { name: "直接比較の詳細・変更案を見る", exact: true }).click();
  await expect(comparison.locator('.agent-selected-preview')).toContainText(proposedDirect);
  await expect(adopt).toBeEnabled();
  await comparison.getByRole("button", { name: "MemGPT型の詳細・変更案を見る", exact: true }).click();
  await expect(comparison.locator('.agent-selected-preview')).toContainText(proposedDirect);
  await comparison.getByRole("button", { name: "直接比較の詳細・変更案を見る", exact: true }).click();
  await expect(comparison.locator('.agent-connection-status')).toHaveText('接続済み');
  const cardMetrics = await comparison.locator('.agent-result-button').evaluateAll(buttons => buttons.map(button => {
    const title = button.querySelector('.agent-result-title'), rect = element => { const r = element.getBoundingClientRect(); return { left: r.left, width: r.width }; };
    const style = getComputedStyle(button);
    return { button: rect(button), title: rect(title), justifyContent: style.justifyContent, justifyItems: style.justifyItems };
  }));
  assert.equal(cardMetrics.length, 3, 'all three successful method cards are present');
  assert.ok(cardMetrics.every(item => Math.abs(item.title.left - cardMetrics[0].title.left) < 0.5), `method headers share one left edge: ${JSON.stringify(cardMetrics)}`);
  const cardParts = await comparison.locator('.agent-result-button').evaluateAll(buttons => buttons.map(button => {
    const selectors = ['.agent-result-title', '.agent-result-summary', '.agent-elapsed', '.agent-result-hint'];
    return selectors.map(selector => button.querySelector(selector)?.getBoundingClientRect().left ?? null);
  }));
  assert.ok(cardParts.every(parts => parts.every(left => left !== null && Math.abs(left - parts[0]) < 0.5)), 'method, summary, elapsed time and detail link align inside each clickable card');
  if (process.env.ABKP_UI_SCREENSHOT_PATH) {
    console.log(`ABKP_CARD_TITLE_LEFTS=${cardMetrics.map(item => item.title.left.toFixed(2)).join(',')}`);
    await page.screenshot({ path: process.env.ABKP_UI_SCREENSHOT_PATH, fullPage: true });
  }

  // Keep the comparison mounted while exercising synthetic method failures.
  for (const [failure, status] of [
    ["モデルから応答を取得できませんでした。", "モデルに接続できません"],
    ["model not found", "モデルが見つかりません"],
    ["AI参考案の生成が時間内に完了しませんでした。", "応答がタイムアウト"],
    ["モデルの応答形式を確認できませんでした。", "応答形式を確認できません"],
    ["synthetic API failure", "AI APIエラー"],
  ]) {
    forcedFailure = failure;
    memgptUnavailable = true;
    await comparison.locator('.agent-methods input[type="checkbox"]').nth(0).uncheck();
    await comparison.locator('.agent-methods input[type="checkbox"]').nth(2).uncheck();
    await generate.click();
    await expect(generate).toBeEnabled();
    await expect(comparison.locator('.agent-connection-status')).toHaveText(status);
    await expect(page.getByRole("article", { name: "直接比較の結果" })).toContainText("対象条件を追記する案です");
    await expect(page.getByRole("article", { name: "GA型の結果" })).toContainText("作業場面を分ける案です");
  }
  memgptUnavailable = false;
  const retryCount = calls.length;
  forcedFailure = 'retry only this method';
  memgptUnavailable = true;
  await comparison.getByRole('article', { name: 'MemGPT型の結果' }).getByRole('button', { name: 'この方式を再試行', exact: true }).click();
  await expect(generate).toBeEnabled();
  assert.equal(calls.length, retryCount + 1, 'retry invokes only the failed method');
  assert.equal(calls.at(-1).method, 'memgpt');
  await expect(page.getByRole('article', { name: '直接比較の結果' })).toContainText("対象条件を追記する案です");
  await expect(page.getByRole('article', { name: 'GA型の結果' })).toContainText("作業場面を分ける案です");
  memgptUnavailable = false;
  await comparison.getByRole('button', { name: '3方式を選択', exact: true }).click();

  await page.setViewportSize({ width: 1440, height: 900 });
  const wideAdvice = await comparison.locator('.network-comparison-advice').boundingBox();
  const wideEditor = await comparison.locator('.network-comparison-editor').boundingBox();
  assert.ok(wideAdvice && wideEditor && Math.abs(wideAdvice.y - wideEditor.y) < 12 && wideAdvice.x + wideAdvice.width <= wideEditor.x, '1440x900 retains the desktop two-column workspace without zoom');
  await page.locator(".agent-advice").screenshot({ path: "/tmp/abkp-agent-advice-1440x900.png" });
  await page.setViewportSize({ width: 1920, height: 1080 });
  const largeAdvice = await comparison.locator('.network-comparison-advice').boundingBox();
  const largeEditor = await comparison.locator('.network-comparison-editor').boundingBox();
  assert.ok(largeAdvice && largeEditor && Math.abs(largeAdvice.y - largeEditor.y) < 12 && largeAdvice.x + largeAdvice.width <= largeEditor.x, '1920x1080 retains the desktop two-column workspace without zoom');
  await page.locator(".agent-advice").screenshot({ path: "/tmp/abkp-agent-advice-1920x1080.png" });
  await page.setViewportSize({ width: 1080, height: 1000 });
  await page.locator(".agent-advice").screenshot({ path: "/tmp/abkp-agent-reference-preview.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "agent editor should fit a mobile viewport");
  const mobileAdvice = await comparison.locator('.network-comparison-advice').boundingBox();
  const mobileEditor = await comparison.locator('.network-comparison-editor').boundingBox();
  assert.ok(mobileAdvice && mobileEditor && mobileEditor.y > mobileAdvice.y && Math.abs(mobileEditor.x - mobileAdvice.x) < 2, 'the narrow layout stacks the editable form below AI advice');
  const cancelledMethod = pauseNextMethod('memgpt');
  const completedCalls = calls.length;
  await generate.click();
  await expect(page.getByRole("article", { name: "直接比較の結果" })).toContainText("対象条件を追記する案です");
  await expect(page.getByRole("article", { name: "MemGPT型の結果" })).toContainText("作成中…");
  await expect(page.getByRole("article", { name: "GA型の結果" })).toContainText("実行待ち");
  assert.deepEqual(calls.slice(completedCalls).map(body => body.method), ['direct', 'memgpt']);
  cancelledMethod.cancelled = true;
  await page.getByRole('button', { name: '生成を中止', exact: true }).click();
  cancelledMethod.resume();
  await cancelledMethod.settled;
  await expect(generate).toBeEnabled();
  await expect(page.getByRole("article", { name: "MemGPT型の結果" })).toContainText("中止しました。");
  await expect(page.getByRole("article", { name: "GA型の結果" })).toContainText("中止しました。");
  await expect(page.getByRole("article", { name: "直接比較の結果" })).toContainText("対象条件を追記する案です");
  // Let the aborted fetch settle before checking that queued GA never starts.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(calls.length, completedCalls + 2, "cancel must not start the queued method and must preserve the completed proposal");
  assert.equal((await getState()).revision, 0, "generation and cancellation must not mutate ledger state");
  await page.getByRole("button", { name: "直接比較の詳細・変更案を見る", exact: true }).click();
  await expect(adopt).toBeEnabled();
  const callsBeforeAdopt = calls.length;
  await adopt.click();
  await expect(comparison).toBeVisible();
  await expect(page.getByLabel("修正後の指示", { exact: true })).toHaveValue(proposedDirect);
  await expect(page.getByLabel("修正理由", { exact: true })).toHaveValue(/AI参考案：直接比較 \/ 設定済みモデル/);
  assert.equal(calls.length, callsBeforeAdopt, "opening a prefilled correction form must not regenerate advice");
  const afterAdopt = await getState();
  assert.equal(afterAdopt.revision, 0, "adopting advice only changes local form state");
  assert.equal(afterAdopt.payload.cards[0].directive.text, target.text);

  await page.getByRole("button", { name: "保存して承認経路を設定", exact: true }).click();
  await expect(page.locator(".correction-preview")).toBeVisible();
  const saved = await getState();
  assert.equal(saved.revision, 1);
  assert.equal(saved.payload.cards[0].directive.text, target.text);
  assert.equal(saved.payload.cards[0].pendingCorrection.directive.text, proposedDirect);
  assert.equal(saved.payload.cards[0].status, "draft");
  assert.deepEqual(saved.payload.cards[0].route, []);

  const callsBeforeDisabledConfig = calls.length;
  enabled = false;
  await page.setViewportSize({ width: 1080, height: 1000 });
  await page.getByRole("navigation").getByRole("button", { name: "知識ネットワーク", exact: true }).click();
  await page.locator(".network-result > button").filter({ hasText: "dir-0001" }).click();
  await page.getByRole("button", { name: "修正案を作成", exact: true }).click();
  await expect(page.locator('.agent-advice')).toContainText('AI未設定');
  await expect(generate).toBeVisible();
  await expect(generate).toBeDisabled();
  await expect(page.locator('.agent-permission-note')).toContainText('AI参考案は設定されていません');
  await expect(page.locator('.agent-methods')).toBeVisible();
  await expect(page.locator('.agent-result')).toHaveCount(0);
  await expect(page.getByLabel('特に確認したいこと（任意）', { exact: true })).toBeVisible();
  await expect(page.locator('.agent-methods input').first()).toBeDisabled();
  await expect(page.getByLabel('特に確認したいこと（任意）', { exact: true })).toBeDisabled();
  await expect(page.getByLabel('修正後の指示', { exact: true })).toBeEnabled();
  await expect(page.getByLabel('適用範囲', { exact: true })).toBeEnabled();
  await expect(page.getByLabel('修正理由', { exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'キャンセル', exact: true }).click();
  assert.equal(calls.length, callsBeforeDisabledConfig, 'disabled AI cannot send another request');
  assert.deepEqual(errors, []);
  assert.equal(logs, "");
  assert.equal(JSON.parse(await readFile(join(dir, "state.json"), "utf8")).revision, 1);
});
