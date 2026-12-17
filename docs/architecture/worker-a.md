# Worker A：固定源同步、版本与差分

本任务书独立于本地报告。历史版本曾记载计划起点 `d1ca2954789394a01084ea081ed894fa121f2488`；项目负责人随后指定的 A/B 实际共同开发基准为 `86de73274894768398ee03ca41e0174280da7277`，Worker A/B 均从该 commit 创建。开始前确认实际 Worker 分支包含 `docs/architecture/ledger-contract-v2.md`，并按该文件实施。

## 目标

固定获取 `abist-co-ltd/catia-agent-pipeline/resources/expert_directives.json`，校验后发布本机持久目录中的不可变版本与 v2 manifest；按 directive ID 计算稳定差分，处理幂等、锁冲突、损坏输入与崩溃恢复。增加容量实现前完成 517 与 1000 条合成数据容量测试。同步不触发应用部署。

## 接口依赖

- 必须实现/消费契约中的 manifest v2、版本 ID、哈希、项目隔离、storage adapter 与 diff 结构。
- 固定模式只读取固定 repo/path 和 ref；记录解析出的 commit/blob SHA。测试只能使用 mock fetch。
- project_id 映射由负责人尚未批准。Supervisor 提供已审核 mapping config 前，拒绝发布任何无法唯一映射的数据；不添加临时映射。
- B 消费 A 的 manifest/diff。可与 B 并行开发本地同步器及纯数据 diff；在 API 联调前先向 Supervisor 提交 schema/样例供冻结，不得自行改变契约。

## 修改范围

**可修改：**

- `scripts/ledger-sync.mjs`
- `shared/directives.js`（解析 schema、容量验证；先确保严格校验及兼容性）
- 新增 `shared/ledger-version-contract.js`、`shared/ledger-diff.js`
- 新增或修改 `tests/ledger-sync.test.js`、`tests/ledger-input.test.js`
- 新增 Worker A 专属测试：`tests/ledger-sync-v2.test.js`、`tests/ledger-diff-v2.test.js`（若采用不同文件，先告知 Supervisor）

**只读共享：**

- `docs/architecture/ledger-contract-v2.md`、`tests/ledger-fixtures.js`
- `server/index.js`、`server/ledger-catalog.js`、`shared/domain.js`、所有 `client/src/**`
- `package.json`、`package-lock.json`、`tests/ledger-versions*`、`tests/knowledge-graph*`

任务书、架构契约、公共 fixture、package scripts/dependencies 和存储 API 属 Supervisor 管理。若需改动，提交变更建议，不要直接编辑。

## 禁止操作

- 不读取、复制或输出真实台账正文；不改 `docs/expert_directives.json`。
- 不调用真实 GitHub API；不读取凭据；不调用模型、AWS、生产数据库。
- 不启用 GitHub Actions/launchd，不创建计划任务，不部署应用。
- 不放宽限制而不跑端到端容量门槛；不截断、覆盖或删除历史 snapshot/审批状态。
- 不改 B/C 边界文件、package 文件、其他 Worktree 或 branch；不 push。
- 未知、空、重复或歧义 project_id 必须拒绝；不得以项目名或单项目环境猜测映射。

## 测试要求

使用 `tests/ledger-fixtures.js` 虚构数据、临时目录和 mock fetch。覆盖：重复执行与恢复旧内容、同秒更新、500/501/517/1000 条、超过旧 1 MiB 边界的合成 payload、重复 ID、空/坏 JSON、属性/正文差分、映射缺失/未知/歧义/混合项目、锁冲突、网络失败、损坏 manifest/snapshot、写入中断、目录重建。错误路径验证活动 manifest 和所有已发布 snapshot 不变。

至少运行：

```sh
node --test tests/ledger-sync.test.js tests/ledger-input.test.js tests/ledger-sync-v2.test.js tests/ledger-diff-v2.test.js
npm test
npm run build
```

与 B 集成后还须通过 C 的契约和浏览器全链路测试。所有输出写到临时目录；记录解析、diff、写入、读取耗时/峰值内存/字节数，延迟 SLO 未批准前只报告实测，不宣称 SLA 合格。

## 验收条件

- 同一项目、相同规范内容重复同步不产生新版本；真实变化产生独立版本；恢复旧值是新序号版本；旧文件哈希不变。
- manifest v2 符合冻结契约，历史 v1 可读且未被重写；映射未知时 fail closed。
- added/removed/modified/unchanged 稳定排序、属性与正文变化可区分、输出可重算。
- 原子发布最后切换 manifest；各类故障不改变 latest；并发不会重复 sequence。
- 517 和 1000 条通过完整 A 侧解析、diff、持久化测试，无静默截断；在 B 集成后再完成 API/UI 链路。
- `package.json` 和 `package-lock.json` 未改。所有差异均限于本 Worker 文件边界。

## 完成报告格式

提交 SHA；改动文件；manifest/diff 实际实现与契约偏差；测试命令及通过/失败/跳过；517/1000 每层耗时、内存与字节；映射未决依赖；失败恢复结果；已知风险；供 B 调用的 mock 示例。不得附真实正文、凭据或生产日志。
