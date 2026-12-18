# AI 长上下文比较 — 独立业务 QA 验收计划

状态：**准备阶段**。尚未整合 A/B，未运行本套件，无任何通过结论。基线 commit：`30d89870a884c49cde74511d75bb791383ab1e6d`。

## 范围与边界

- 只用虚构数据（`tests/ai-long-context-fixtures.js`），长度范围按真实台账结构建模：text 1500–4200、scope 180–700、source 120–420、note 300–900 字符，topics 14–30、history 5–12 条；不读取或复制真实台账。
- 不使用真实凭据/.env/真实审批、不写 3009、不连外部模型/AWS/GitHub/生产库；服务只绑定 `127.0.0.1`。
- 产物（截图、`results.json`）写到 `/private/tmp/abkp-ai-long-context-qa/<mode>-<时间>/`，不提交。`results.json` 仅含用时、调用次数、状态，不含正文。
- 断言标记：`[FIXTURE]` = 真实服务+真实浏览器，但模型响应由 Playwright 固定替代；`[OLLAMA-E2E]` = 本机 Ollama `qwen2.5:3b` 真实推理，无 mock；`[BROWSER]` = 真实浏览器与服务，不涉及模型。

## 运行命令与前提

```
# 现在即可（无浏览器、无模型）：仅校验 fixture
node --test tests/ai-long-context-fixtures.test.js

# 整合后阶段 1：固定响应（先于真实模型）
npm run build && AI_QA_MODE=fixture node --test tests/ai-long-context-acceptance.browser.js

# 整合后阶段 2：真实 Ollama，串行，一次只跑一个
AI_QA_MODE=ollama node --test --test-concurrency=1 tests/ai-long-context-acceptance.browser.js
```

前提：Node ≥22；依赖已安装；Chromium 可用（`CHROMIUM_PATH` 可覆盖）；`ollama list` 含 `qwen2.5:3b`（阶段 2）；不得并行启动其它 Ollama 推理。套件通过 `scripts/start-local-preview.mjs --catalog <合成目录>` 启动隔离本地预览（会构建前端，数据目录在临时位置）。

注意：`SEL` 表中的标签/选择器取自整合前 UI；A/B 改了卡片、diff、披露区的文案后，只在 `SEL`（及文件内少数 `.agent-*` class 选择器）调整并在报告记录，不得删除断言。

## 断言矩阵

| # | 需求 | 断言 | 类型 |
|---|---|---|---|
| 1 | 1440×900 / 1920×1080 布局 | 原文区在工作区上方；AI 区与修正表单同排；无横向溢出；无 page error；截图 01 | BROWSER |
| 2a | 打开比较不调用模型 | 调用数为 0 | BROWSER |
| 2b | direct / memgpt / ga 单独 | 各恰好 1 次请求，仅该卡片有结果 | FIXTURE / OLLAMA-E2E |
| 2c | 三者同选 | 顺序串行 direct→memgpt→ga；截图 02 | FIXTURE / OLLAMA-E2E |
| 2d | 独立失败/重试 | 单方法失败不影响其它；重试后三者重新运行 | FIXTURE（真实模型不做故障注入） |
| 3 | 长输入无静默截断 | 请求含两条 directive ID；v2 原文末尾标记 `long-0001-v2-END` 在界面可见；记录请求体大小 | BROWSER + 实际请求 |
| 4/5 | 摘要卡 → 详情/diff | 选择前无预览；点详情后本文/范围/キーワード diff 与不确定点、确认事项、根拠、trace 披露均出现；截图 03/04/05 | FIXTURE / OLLAMA-E2E |
| 6 | 应用到表单 | 表单非空；人工追记与可编辑理由保留；改动“想确认的事”不丢失；除工作副本外无写入；截图 06 | FIXTURE / OLLAMA-E2E |
| 7 | 审批入口 | 打开“承认经路设定”页，不点击“申请”；截图 07 | BROWSER |
| 8a | 身份与切换 | 切到旧版本后无 v2 结果/工作副本/未保存修改混入；比较对象切换清空结果且不调用模型 | BROWSER |
| 8b | 快照/审批隔离 | 合成快照 sha256 不变；`cores` 不变；无 approve/submit/import/core 写请求 | BROWSER |
| 9 | 耗时/调用数 | `results.json` 的 `perMethod`/`requestsInOrder`：每方法请求数、模型调用数、elapsedMs，无正文 | OLLAMA-E2E |

## 截图（`/private/tmp/...` 下）

01-comparison-layout.png · 02-ai-three-results.png · 03-direct-diff.png · 04-memgpt-diff.png · 05-ga-diff.png · 06-apply-to-form.png · 07-approval-entry.png（另有 `layout-1440x900.png`、`layout-1920x1080.png`）。

## 已知缺口（需整合后确认）

- A/B 新增的 UI 文案/class 未知，`SEL` 可能需调整。
- 项目隔离（不同 internalProjectId）本套件只覆盖版本隔离；跨项目由服务端既有测试与契约测试覆盖，如需浏览器级请由 Supervisor 指示。
- 本机 3b 模型输出质量不可保证，真实阶段只断言结构、顺序、不变量，不断言文本内容。
