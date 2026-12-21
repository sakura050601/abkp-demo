# AI A/B/F 整合 — 独立 QA 执行手册（补充 `ai-ab-integration-acceptance-matrix.md`）

状态：**准备阶段**。基线 `9855f8e`（矩阵 commit `5886cdf`）。未收到候选 SHA；**本文件任何项均未运行，无通过结论**。
A/B/F 的具体范围以 Supervisor 给出的候选 SHA 与任务书为准；本文件以“已有 AI 建议、台账 v2 及本地预览”为已知基线，F 视为待确认的第三块集成。

## 1. 对矩阵 5886cdf 的缺口（审阅结论）

| # | 缺口 | 处理 |
|---|---|---|
| G1 | 矩阵只写 `CHROMIUM_PATH` 需“核对”。已核对：`agent-advice.browser.js`、`knowledge-graph.browser.js` 默认 `/usr/bin/chromium`（macOS 不存在，不设变量会失败）；`auth.browser.js`、`ai-long-context-acceptance.browser.js` 默认 Playwright 自带或要求变量；全部带 `--no-sandbox` | 每条浏览器命令前统一加 `CHROMIUM_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"`（§3） |
| G2 | `npm test` 的 glob 为 `tests/*.test.js`，**不含** `tests/integration/ledger-v2/synthetic-ledger.test.js` | 单列命令 §3 U1b |
| G3 | `preview:ollama`/`--ollama` 默认读取“已同步台账”（真实 `resources/ledgers/`），矩阵未禁止。会把真实正文送给本地模型并读真实数据 | 禁用默认；必须 `--catalog <合成目录>`，禁止无参数启动（§4） |
| G4 | 预览会读取 `.env` 中 `AGENT_MODEL_URL/AGENT_MODEL/AGENT_API_KEY`；若 `.env` 指向外部模型则违规 | 启动前不读取 `.env` 内容；用显式环境变量覆盖并在启动日志核对目标为 `127.0.0.1:11434`；无法确认则 BLOCKED（§4） |
| G5 | 矩阵“9 项截图”未列清单 | §8 |
| G6 | 矩阵未给分档 prompt 的具体构造与 8192 上下文预算边界 | §5 |
| G7 | 矩阵未定义 409（上下文指纹变化）与客户端断开→服务端 abort 的检查 | 已读源码：`/api/agent-advice` 断开即 abort；完成后指纹变化返回 409。纳入 F4/F7（§6） |
| G8 | Ollama 严格串行未落地为操作规程 | §5.1 |
| G9 | 性能证据的采集方法（服务端耗时、RSS、请求字节）未定义 | §7 |
| G10 | 隔离写状态流程未定义（工作副本/审批写到哪里） | §4 |

## 2. 现在可做（准备）与需整合项

| 断言类 | 现在（基线 9855f8e，仅准备/基线测量） | 需 A/B/F 候选 SHA |
|---|---|---|
| fixture 自检 `tests/ai-long-context-fixtures.test.js` | 可运行（无服务无浏览器），属基线健全性，不是候选通过证据 | — |
| `npm test` / build / 5 个浏览器套件 | 可在基线上取“基线结果”用于对比回归；**不得**当作候选验收 | 候选上必须重跑 |
| 命令/路径/权限核对（G1–G3） | 已完成（只读） | — |
| Ollama 可用性探测：`ollama list`、`ollama ps`、对 `127.0.0.1:11434` 单次合成短 prompt | 可做，作环境就绪记录 | 真实方法 direct/memgpt/ga 行为需候选 |
| 登录/角色（A1–A4）、项目/版本隔离（V1–V6）、证据（E1–E5）、F1–F7、W1–W5、M1–M6 | 仅可预写脚本/合成数据；不得宣称结果 | 全部需候选 |
| diff 范围审查（文件边界、硬编码上限、角色/路由、日志含正文） | 候选出现后 | 需候选 |

## 3. 精确命令（Phase 2 顺序，全部串行；工作目录为本 Worktree，已检出候选 SHA）

```sh
export CHROMIUM_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
export ART=/private/tmp/abkp-qa-$(git rev-parse --short=8 HEAD)/$(date -u +%Y%m%dT%H%M%SZ); mkdir -p "$ART/screenshots"
git rev-parse HEAD; git status --short           # 仅允许 " M package-lock.json"
git diff --stat 9855f8e..HEAD | tee "$ART/diff-stat.txt"

# U 单元/构建
node --test tests/ai-long-context-fixtures.test.js          # U0 fixture 自检
npm test 2>&1 | tee "$ART/U1-npm-test.log"                  # U1
node --test tests/integration/ledger-v2/synthetic-ledger.test.js   # U1b（不在 npm test glob 内）
npm run build 2>&1 | tee "$ART/U2-build.log"                # U2

# B 浏览器（各自内部 build；依次执行，不并行）
npm run test:browser          # B1 登录
npm run test:graph:browser    # B2 图谱
npm run test:ledger:browser   # B3 版本
npm run test:agent:browser    # B4 Agent Advice
npm run build && node --test tests/ledger-workflow-v2.browser.js              # B5
npm run build && AI_QA_MODE=fixture node --test tests/ai-long-context-acceptance.browser.js   # B6
# 真实模型（最后，--test-concurrency=1）
npm run build && AI_QA_MODE=ollama node --test --test-concurrency=1 tests/ai-long-context-acceptance.browser.js   # M 阶段
```
每条记录退出码与 pass/fail/skip；本机监听/Chrome 被沙箱拒绝 → `BLOCKED(环境)`，不提权。

**API 级检查**（对 §4 的本地合成服务，端口随机，仅 127.0.0.1，用 `curl`）：
- `GET /api/agent-advice/config`；`POST /api/agent-advice`（method ∈ direct|memgpt|ga；`relatedCardIds` ≤4；非法 method/超长 → 4xx，记录状态码与错误类别）。
- `GET /api/v2/ledger-versions`、`/api/v2/ledger-versions/:versionId`、`/api/v2/ledger-diffs`；`POST /api/v2/ledger-workspaces`；`PUT /api/v2/ledger-workspaces/:id/entries/:directiveId`。
- 预览模式对应 `/api/local-preview/ledger-versions*`、`/api/local-preview/ledger-workspaces*`（见 `server/index.js`）。
- 无认证、错误角色、他项目 versionId、伪造 `projectId`/`sourceProjectId` 请求：期望 401/403/404 且无正文回显。

## 4. 隔离写状态规程

1. 合成数据：用 `tests/ledger-fixtures.js` / `tests/integration/ledger-v2/synthetic-ledger.js` 生成虚构目录（405 条、517 条、1000 条各一份，至少两个 `internalProjectId`，含同 directiveId 跨项目），放 `$ART/synthetic-catalog/`。禁止读取 `resources/ledgers/`、`docs/expert_directives.json`（后者若为真实内容也不得用，除非确认为虚构）。
2. 启动：`node scripts/start-local-preview.mjs --catalog "$ART/synthetic-catalog" --ollama qwen2.5:3b --port <空闲端口>`。**不得**无参数或 `--ledger` 指向真实文件。预览使用 `mkdtemp('abkp-local-preview-')` 数据目录；记录该目录用于写后核对。
3. 模型目标：不读 `.env`；以显式 `AGENT_PROVIDER/AGENT_MODEL_URL=http://127.0.0.1:11434/AGENT_MODEL=qwen2.5:3b` 环境变量启动（若脚本不接受则 BLOCKED 并报告，不查看 `.env`）。启动日志确认模型目标本机。
4. 写前/写后：对合成 catalog 与预览数据目录各做文件树 + sha256（`hash-before/after.txt`）。期望：catalog 与快照字节不变；变更仅在工作副本目录；AI 调用本身不产生写入。
5. 审批：只在合成状态（`DATA_DIR` 临时目录）执行，不触及仓库 `resources/`、`.env`、生产 Supabase；若审批需认证后端，使用 `tests/auth-support.js` 的合成认证；不可用则 W3–W5 该部分 BLOCKED。
6. 收尾：核对 `git status` 无新增（`resources/ledgers/**` 被忽略，也要 `ls` 对比前后）；临时目录保留至报告完成后由负责人决定，不自动删除历史数据。

## 5. 长文合成 Ollama 用例（虚构，`qwen2.5:3b`）

上下文预算：`OLLAMA_CONTEXT_WINDOW=8192`，安全余量 768 token，输出上限 `outputTokenLimit`；可用输入字符 ≈ `8192 − outputTokens − 768 − system.length`（`agent-provider.js:124`，按字符近似）。

| 档 | 构造（日语虚构，由 `tests/ai-long-context-fixtures.js` 生成/拼接） | 期望 |
|---|---|---|
| S 短 | 1 条 ≈300 字符 text，scope/source 各 ≈100，topics 5 | 成功；记录 |
| M 中 | 2 条（v1/v2 对比）text ≈1500、topics 14、history 5 | 成功；记录 |
| L 长 | 2 条 text 4200、scope 700、source 420、note 900、topics 30、history 12（fixture 上限） | 成功，或显式超预算错误；**不得静默截断**（请求含全部 directive ID，v2 末尾标记 `long-0001-v2-END` 在界面可见） |
| XL 超限 | L 档再放大至超过预算 | 必须显式错误/分批提示，不返回“完整”假象 |

每档 × direct / memgpt / ga / 三者组合 × 冷/温，共 4×4×2=32 格；**真实模型最多跑 S/M/L 全矩阵 24 格 + XL 仅 direct 1 格**，其余记 NOT RUN 并说明。每格记录 §7 字段；只断言结构（卡片字段齐全、证据引用 ⊂ 输入、无写请求），不断言文字内容。

### 5.1 严格串行规程
- 一次只有一个 Ollama 推理：不并行启动 Playwright 套件、不并行 curl；每格完成（响应或取消/超时已确认 `ollama ps` 无遗留请求）再进入下一格。
- 全程仅 `--test-concurrency=1`；M 阶段前确认无其它进程使用 Ollama（`ollama ps` 为空或仅 qwen2.5:3b 空闲）。
- 冷：`ollama stop qwen2.5:3b` 后首个请求；温：紧随其后。顺序固定：冷 direct → 温 direct → memgpt → ga → 组合（组合内部本身串行 direct→memgpt→ga）。
- 不得修改系统 Ollama 配置；故障注入（F1/F2）只用预览端点配置或 Playwright route，不停止/改动用户的 Ollama 模型。

## 6. 版本/项目隔离与故障补充检查

- V-API：同一合成项目内 405↔517 `versionId` 往返：条数（响应 `total`）= 合成数；分页遍历累计 = total（无遗漏/重复）；`/api/v2/ledger-diffs` 结果由程序重算（新增 112 之类只在合成数据按构造值核对，不硬编码真实值）。
- V-AI：先在 v(517) 生成建议，再切 v(405)：UI 无旧建议；对同 directiveId 的请求，`contextHash` 不同；用 curl 重放旧 `contextHash` 的上下文需被 409/拒绝。
- V-项目：两项目同 directiveId，A 用户读 B 的 versionId/workspace → 404；工作副本唯一性 `(projectId, sourceVersionId)`。
- F7（G7）：请求进行中通过另一连接修改工作副本/审批 → 响应 409 且 UI 提示“再読み込み”，旧结果不展示为有效。
- F4 补：关闭页面/取消后检查服务端日志无后续 `modelCall`，`ollama ps` 在合理时间内清空。

## 7. 性能证据采集

- 端到端耗时：Playwright `performance.now()` 包裹点击→结果可见；服务端耗时取响应 metrics（`elapsedMs`、`contextWindow`、`outputTokenLimit`，`agent-provider.js:138`）。
- 调用数：以每方法服务端 metrics/调用计数或 Playwright 请求计数 + Ollama 调用数（`ollama ps` 前后/服务日志）；MemGPT/GA 多次调用如实记录。
- 字节：`request.postData().length`、响应 `content-length`/`Buffer.byteLength`。
- 内存：`ps -o rss= -p <服务PID>` 在每格前/后采样；无法取得则写 `null`，不估算。
- 容量用例（500/501/517/1000，2000 探索）：解析/diff/API wall time 取自既有 v2 测试输出（`npm test` 日志）；图谱渲染与交互用 B2 + 手动脚本；**不判定 SLO**（待负责人批准）。
- 全部结果写 `$ART/results.json`，不含正文。

## 8. 九张截图计划（合成数据；路径 `$ART/screenshots/`）

| # | 文件名 | 内容 | 视口 |
|---|---|---|---|
| 1 | `01-version-selector-517.png` | 默认最新 517 版，选择器+总数+项目筛选 | 1440×900 |
| 2 | `02-version-switched-405.png` | 切到 405 历史版，计数/图谱已刷新 | 1440×900 |
| 3 | `03-ai-three-methods-cards.png` | direct/memgpt/ga 摘要卡（Ollama 真实或 fixture，标注模式） | 1440×900 |
| 4 | `04-ai-detail-diff-evidence.png` | 详情：本文/范围 diff、证据、不确定点、trace | 1440×900 |
| 5 | `05-ai-partial-failure.png` | 单方法失败，其余保留（fixture 注入） | 1440×900 |
| 6 | `06-model-unavailable-or-timeout.png` | 模型不可用/超时的错误与重试入口 | 1440×900 |
| 7 | `07-apply-to-form-manual-edit.png` | 采纳建议后表单+人工追记+可编辑理由 | 1920×1080 |
| 8 | `08-project-isolation-denied.png` | 他项目版本被拒（404/无权限界面） | 1440×900 |
| 9 | `09-approval-entry-isolated.png` | 承认入口（未点击申请），隔离合成状态 | 1920×1080 |

截图后人工确认仅含虚构内容；失败用例的截图同样保留。既有 `ai-long-context-acceptance-plan.md` 的 01–07/layout 截图名与本表并存，Phase 2 报告需给出两者映射。

## 9. 待 Supervisor 确认（阻塞候选运行）

1. 候选 SHA 与 A/B/F 的范围与契约/任务书路径（本 Worktree 内不存在 A/B/F 专用任务书，仅 `ORCA_WORKER_D_TASK.md` 与 `docs/architecture/worker-*.md`）。
2. 预览是否接受显式环境变量覆盖模型目标（G4）；否则是否可在不读取 `.env` 的前提下确认其内容安全。
3. 取消/重试/部分失败的契约预期（单方法重试 vs 全部重试）。
