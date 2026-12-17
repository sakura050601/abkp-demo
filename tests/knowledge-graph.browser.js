import test from "node:test";
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { emptyState, apply, demoUsers } from "../shared/domain.js";
import { graphFixtureDirectives, syntheticLedger } from "./ledger-fixtures.js";
test(
  "graph explorer with a fictional fixture: inspect, expand, compare, history and correction",
  { timeout: 60000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "abkp-graph-"));
    const s = emptyState(),
      directives = graphFixtureDirectives(),
      ledger = syntheticLedger(directives);
    apply(s, demoUsers[0], demoUsers, "import_directives", {
      ledger,
      filename: "expert_directives.json",
      consent: true,
    });
    await writeFile(
      join(dir, "state.json"),
      JSON.stringify({ revision: 0, payload: s }),
    );
    const port = 4399,
      origin = `http://127.0.0.1:${port}`;
    const proc = spawn(process.execPath, ["server/index.js"], {
      env: {
        ...process.env,
        NODE_ENV: "test",
        PORT: String(port),
        DEMO_MODE: "true",
        DEMO_AUTH_BYPASS: "true",
        DATA_DIR: dir,
      },
      stdio: "pipe",
    });
    let logs = "";
    proc.stderr.on("data", (d) => (logs += d));
    t.after(async () => {
      proc.kill();
      await rm(dir, { recursive: true, force: true });
    });
    for (let i = 0; i < 80; i++) {
      try {
        if ((await fetch(origin + "/api/health")).ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    const browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
      headless: true,
      args: ["--no-sandbox"],
    });
    t.after(() => browser.close());
    const page = await browser.newPage({
        viewport: { width: 1600, height: 1000 },
      }),
      errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(origin);
    await page
      .getByRole("navigation")
      .getByRole("button", { name: "知識ネットワーク", exact: true })
      .click();
    await expect(
      page.getByRole("heading", { name: "知識ネットワーク", exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel("台帳の日付", { exact: true })).toBeVisible();
    assert.ok((await page.locator(".graph-node").count()) <= 100);
    await page.screenshot({
      path: "/tmp/abkp-graph-overview.png",
      fullPage: true,
    });
    const firstId = await page
      .locator(".graph-node")
      .first()
      .getAttribute("aria-label");
    const initial = await page
      .getByRole("button", { name: firstId, exact: true })
      .getAttribute("transform");
    await page.getByRole("button", { name: "右に回転", exact: true }).click();
    await expect(page.getByRole("button", { name: firstId, exact: true }))
      .not.toHaveAttribute("transform", initial);
    await page
      .getByRole("button", { name: "表示位置をリセット", exact: true })
      .click();
    await expect(page.getByLabel("ノードのドラッグ方法")).toHaveValue("group");
    const node = page.locator(".graph-node").first();
    await node.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator('.graph-node.selected')).toHaveAttribute('transform', 'translate(480 290)');
    await page
      .getByRole("button", { name: "このノードの周辺を表示", exact: true })
      .click();
    await expect(page.locator(".graph-node.knowledge").first()).toBeVisible();
    await page
      .getByRole("button", { name: "キーワード全体", exact: true })
      .click();
    await page.getByRole("button", { name: "選択を解除", exact: true }).click();
    await page.locator(".network-result input").nth(0).check();
    await page.locator(".network-result input").nth(1).check();
    await page
      .getByRole("button", { name: "食い違いを比較", exact: true })
      .click();
    await expect(
      page.getByRole("heading", { name: "知識を比較する", exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "この知識の修正案を作成", exact: true })
      .first()
      .click();
    await expect(
      page.getByRole("heading", { name: "修正案を作成", exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel("修正理由", { exact: true })).toHaveValue(
      /食い違い/,
    );
    await expect(page.getByRole("textbox", { name: "修正理由", exact: true })).toHaveAccessibleName("修正理由");
    await page
      .getByLabel("修正後の指示", { exact: true })
      .fill("テスト用の修正内容。承認後にのみ反映する。");
    await page
      .getByRole("button", { name: "保存して承認経路を設定", exact: true })
      .click();
    await expect(page.locator(".correction-preview")).toBeVisible();
  await expect(page.getByRole("region",{name:"承認経路の設定"})).toBeFocused();
  await expect(page.getByRole("heading",{name:"承認経路を設定して申請"})).toBeInViewport();
    await page
      .getByRole("navigation")
      .getByRole("button", { name: "知識ネットワーク", exact: true })
      .click();
    await page
      .getByLabel("知識ネットワークを検索")
      .fill("存在しないキーワードxyz");
    await expect(
      page.getByText("該当する知識がありません", { exact: true }),
    ).toBeVisible();
    await page.getByLabel("知識ネットワークを検索").fill("");
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      "mobile should not overflow",
    );
    await page.screenshot({
      path: "/tmp/abkp-graph-mobile.png",
      fullPage: true,
    });
    assert.deepEqual(errors, []);
    assert.equal(logs, "");
  },
);
