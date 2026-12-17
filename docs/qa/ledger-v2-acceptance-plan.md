# Ledger v2 独立 QA 验收计划（准备阶段）

状态：**准备阶段**。尚无 A+B 整合 commit，本文件不含任何集成测试结果，不构成通过结论。
依据：`docs/architecture/ledger-contract-v2.md`（契约 §n）、`worker-a.md`、`worker-b.md`、`worker-c.md`、`PROJECT_STATUS.md`（均存在）。
QA 分支：`sakura050601/ledger-v2-qa`（起点 `be477b5`）。

## 0. 目标 commit 与来源差异

- 目标 commit：**待定**（A+B 整合后的明确 SHA）。正式阶段第一步把 SHA 写入报告。
- 文档不一致，需 Supervisor 澄清：Worker 任务书写共同起点 `d1ca295…`，`PROJECT_STATUS.md` 写共同基准 `86de732…`（契约冻结 commit）。QA 以整合 commit 的实际祖先关系为准。
- 截至 PROJECT_STATUS（Worker 自报，QA 未验证）：A 未提交（`.git` index.lock 权限）；B 运行中，浏览器测试曾因 Chromium sandbox SIGABRT；A 侧 `npm test` 曾有 16 项因本地监听 EPERM 失败。
- 负责人待决项，QA 默认按“拒绝/只读”验证：project_id 映射、1000 条正式 SLO、v1→v2 迁移与跨 schema diff、v2 工作副本创建角色。

## 1. 范围与原则

- 只用虚构 fixture（`tests/ledger-fixtures.js`、`tests/integration/ledger-v2/synthetic-ledger.js`）、mock fetch、临时目录、本地服务。
- 不读 `.env`/真实台账/凭据；不连 GitHub/AWS/DB/模型；不运行 `npm run ledger:sync`；不触发 Orca Automation、GitHub Actions、launchd；不安装依赖、不 push。
- C 不改产品源码；缺陷以“文件/函数/复现步骤/责任 Worker”报告。
- 不因失败删断言/跳测试/降覆盖。性能只报告实测，SLO 标“待负责人批准”。

## 2. 需求 → 测试 → 证据矩阵

证据统一记：commit SHA、命令、通过/失败/跳过数、日志路径（临时目录）。

| ID | 契约 | 需求 | 测试场景 |
|---|---|---|---|
| R1 | §2 | 规范序列化；`contentSha256` 与 `sha256` 区别；ID 格式；`capturedAt` 不入 ID | 键序打乱同哈希；BOM 去除；数组顺序变→哈希变；篡改快照字节→sha256 校验失败 |
| R2 | §2 | 相同内容 `changed:false`；变化新序号；回退旧值=新序号；并发不重复序号 | 重复×N；A→B→A；双进程并发 |
| R3 | §3 | manifest v2 schema+不变量（latest=首项、sequence 连续、ID 唯一、snapshotKey 在根内、catalogHash 可重算、未知 schemaVersion 拒绝） | 逐不变量破坏一次的负例；`..`/绝对路径 snapshotKey |
| R4 | §4 | v1 只读兼容；v2 不写 v1；损坏 v1 fail closed；无跨 schema diff | 前后对临时副本 `resources/ledgers/` 逐字节哈希；损坏 v1 manifest/快照；`/api/ledger-versions*` 响应与基线一致 |
| R5 | §5 | diff 四类、ID 级、属性/正文区分、presence wrapper、数组顺序即变化、排序稳定、counts 一致 | 每类虚构对象；输出可重算；跨项目/缺失/重复 ID 拒绝 |
| R6 | §6 | 映射 fail-closed：缺失/未知/重复/歧义/混合项目整批拒绝；不推断；全局属性归属不明则停 | 6 类映射负例；失败后活动 manifest 字节不变；无映射时 API 空且不暴露他项目 |
| R7 | §6/§7 | API 项目隔离：项目来自认证上下文；query 不授权；越权/不存在统一 404；错误不回显正文/路径/token | 用户 A 访问项目 B 的 versionId；伪造 `projectId` query；比较 404 体是否与真不存在相同 |
| R8 | §7 | 三个 GET + POST 契约：分页（列表默认50/上限100；详情默认200/上限1000）、cursor 绑定 version、400 校验、字段白名单 | 参数边界；跨版本复用 cursor；缺参/格式错 |
| R9 | §8 | 工作副本：需 `confirm:true`；`(projectId,sourceVersionId)` 唯一、幂等；不同版本独立；不批准；不复用可变 card/core | 重复确认同 id；新版另建；缺 confirm/越权/未映射拒绝 |
| R10 | §8 | **历史审批保护**：core snapshot、批准人/时间、审批事件、退回记录逐字段不变；退役 directive 不删历史；迁移加法式幂等、失败回退；`ledgerBaseline` 只读 | 预置含批准/退回的虚构状态；执行新版同步、创建副本、迁移×2、迁移注入失败；前后深度相等 |
| R11 | §9 | 图谱复合身份 `(projectId,versionId,directiveId)`；同 ID 不跨项目合并；节点字段齐全；原版只读 | 两项目同 directiveId；点击溯源到 snapshot record |
| R12 | §10 | 500/501/517/1000 全链路无静默截断；各层上限一致；原快照字节一致；2000 探索 | 见 §5 |
| R13 | §11 | 失败/并发/恢复，活动 manifest 与审批不变 | 见 §4 |
| R14 | §12 | `LedgerVersionStore` 五方法语义（不可覆盖写、CAS、项目锁）；不连 S3 | 存储接口一致性测试 |
| R15 | §1 | 调度只走 Orca Automations；同步器无内置计划任务；发布与数据分离 | 只读静态检查，不执行 |
| R16 | Worker B | Agent Advice 兼容：原只读请求/证据范围、取消、人工审批边界；provider/提示词/模型选择未改；mock | 既有 `agent-advice*.test.js`、`agent-advice.browser.js`；git diff 核对 |
| R17 | Worker A/B/C | 文件边界、无 package 改动、无真实数据/密钥/运维文件 | `git diff --name-status` 对边界表；敏感模式扫描（不读 `.env`） |

## 3. 正常 / 异常 / 回归

- **正常**：首次同步 seq1；变化后 seq2；列表/详情/diff；版本切换；创建 workspace；图谱显示所选版本与 diff。
- **异常**：R6/R7/R8 负例；R13 全部注入项；缺 confirm；篡改快照；cursor 误用；并发创建同一 workspace；加载失败时 UI 不得展示为完整图（§7、§10）。
- **回归**：既有 `npm test`；v1 `/api/ledger-versions*`；既有审批路线/角色；Agent Advice；既有知识图谱；登录认证。

## 4. 故障注入清单（R13）

每项断言：①活动 manifest 字节不变 ②已发布 snapshot 哈希不变 ③审批状态深度相等 ④错误类别正确，无正文/token/本机路径 ⑤sequence 未被占用。

网络失败；HTTP 401/403/404/429；超时；truncated tree；空/坏 JSON；重复/缺失 ID；超容量；未知/空/重复/歧义 project_id；混合项目；manifest 坏 JSON/哈希错；snapshot 缺失/篡改；磁盘写满（mock 存储抛错）；写 snapshot 后、切 manifest 前中断；切换后崩溃重启；锁被占；锁 owner 状态不确定（应 fail closed）。

## 5. 容量全链路方案（R12）

链路：生成 fixture → 解析+schema → ID 唯一/项目分区 → diff → 不可变存储+manifest → 版本/diff API（分页）→ 前端状态/筛选 → 图谱布局/渲染。

| 规模 | 角色 | 要点 |
|---|---|---|
| 500 | 旧上限基线 | 必须通过；回归对照 |
| 501 | 旧上限+1 | 必须接受且不截断；若产品仍拒绝，须是显式一致的错误而非静默截断，是否允许为待决 |
| 517 | 必测 | 全链路通过；各层计数=517 |
| 1000 | 第一阶段目标 | 全链路通过；详情单页可取（limit 1000）；含等量新增/删除/正文改/属性改、最大字段值、混合项目拒绝 |
| 2000 | **仅探索** | 记录指标与失败点；不作门槛，不据此判 go/no-go |

每规模每层记录：wall time、heap 峰值、序列化字节、请求/响应字节、页数、图谱节点/DOM 数、交互是否阻塞、错误/超时/截断。断言：各层 count 相等；parser/API/存储/UI 条数与字节上限一致（含旧 1 MiB）；前后原快照字节哈希一致。SLO 未批准：只报实测，标“待负责人批准”。

生成器：`tests/integration/ledger-v2/synthetic-ledger.js`（纯虚构、确定性、无依赖）。

## 6. 浏览器 E2E（R11、R12、R16）

仅用可访问 role/name 选择器；本地临时服务+虚构 fixture。

1. 版本列表加载/空/错误状态；键盘切换版本。
2. 选版本显示 directive 与四类 diff；加载中不显示完整图谱。
3. 显式确认创建 workspace；重复点击幂等；另一版本得到另一副本。
4. 517/1000：加载、筛选、图谱渲染；节点计数与 API 一致。
5. 节点溯源到 snapshot record；原版只读。
6. Agent Advice 入口：请求范围、取消、人工审批边界（mock，不触发模型）。
7. 环境风险：Chromium sandbox SIGABRT / 监听 EPERM（Worker 自报）。若 QA 环境相同，记为环境阻塞并请求权限，不得改为跳过。

## 7. 正式阶段命令（仅在整合 commit 上；现在不运行）

在 clean、无 `.env` 的临时副本：

```sh
git rev-parse HEAD && git status --porcelain
git diff --name-status <BASE>..<TARGET_SHA>
node --test tests/ledger-sync.test.js tests/ledger-input.test.js tests/ledger-sync-v2.test.js tests/ledger-diff-v2.test.js
node --test tests/ledger-versions.test.js tests/knowledge-graph.test.js tests/graph-space.test.js tests/ledger-workflow-v2.test.js
npm test
npm run build
npm run test:graph:browser
npm run test:ledger:browser
npm run test:agent:browser
LEDGER_V2_QA_TARGET=<TARGET_SHA> node --test tests/integration/ledger-v2/*.test.js
```

依赖产品实现的集成用例必须在未设置 `LEDGER_V2_QA_TARGET` 时整体跳过，并在报告标“跳过”而非“通过”。当前 `tests/integration/ledger-v2/` 仅有不依赖产品代码的生成器自测。不执行 `npm run ledger:sync`；不运行 Docker build（见 §9）。

## 8. 退出标准

- Go：必测全部通过或失败有最小复现+责任人；无未解决隔离/审批/不可变性问题；候选树无真实台账/凭据/备份/patch/未批准部署或调度文件；517/1000 全链路通过无截断。
- 任一未解决安全/隔离风险 → No-go。
- 报告区分事实 / 推断 / 待决。

## 9. 主 Worktree 部署文件风险（来自 PROJECT_STATUS，QA 未打开这些文件）

- `Dockerfile`、`deploy/Dockerfile.ecs`、两份 dockerignore 重新纳入 ledger index/snapshots，Dockerfile 复制 `resources/ledgers`：镜像可能含真实台账。证明上下文干净前不运行 Docker build。
- `.github/workflows/ledger-daily.yml`（含定时触发）、`deploy/local/ledger-daily.plist.example`（日历触发）：核对未启用且不在候选树。
- `deploy/sync-and-deploy-ledgers.sh`、`scripts/ledger-sync-deploy.mjs`：同步与部署耦合，与契约 §1 冲突；QA 仅核对是否进入候选树。

## 10. 待负责人决策

1. project_id 上游位置、映射表批准人/维护方式、顶层全局属性归属。
2. 1000 条正式延迟/内存/字节门槛与浏览器目标环境。
3. 501 条及超上限行为：接受还是显式拒绝。
4. v1→v2 迁移与跨 schema diff 是否/何时开放。
5. 谁可创建 v2 工作副本（默认沿用现有角色）。
6. 基准 SHA 文档不一致的澄清。
