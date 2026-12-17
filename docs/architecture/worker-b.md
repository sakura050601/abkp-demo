# Worker B：版本 API、图谱与审批工作副本

本任务书可在新 Worktree 独立使用。历史版本曾记载计划起点 `d1ca2954789394a01084ea081ed894fa121f2488`；项目负责人随后指定的 A/B 实际共同开发基准为 `86de73274894768398ee03ca41e0174280da7277`，Worker A/B 均从该 commit 创建。开始前确认 `docs/architecture/ledger-contract-v2.md` 已包含在 Worker 起点，并以其为唯一接口依据。

## 目标

为已授权项目提供版本列表、详情、差分 API；在现有图谱显示所选不可变版本与 ID 级差分；用户明确确认后创建独立审批工作副本。任何新版不得改写旧副本、已有 core snapshot、批准人/时间或审批事件。当前应用已有 `/api/ledger-versions`、`createLedgerCatalog`、`ledgerBaseline` 和 `finalizeLedgerVersion`；优先扩展并保留其校验与只读来源行为。

## 接口依赖

- 消费契约中的 manifest v2、`LedgerVersionStore`、四类差分结构、`/api/v2/ledger-*` 路径/响应。既有 `/api/ledger-versions*` v1 路由保持只读兼容。
- A 尚未合并时，只能使用 mock manifest/diff；不得复制实现 A 的 parser、同步器、diff 算法。
- 从认证服务端上下文取得 `internalProjectId`；源 `project_id` 未映射、混合项目或授权不确定时拒绝展示及写入。
- 新版审批确认采用现有授权角色和路由；业务负责人未确认新审批角色时不增设角色、不扩大权限。

## 修改范围

**可修改：**

- `server/index.js`、`server/ledger-catalog.js`、`shared/domain.js`
- `client/src/LedgerVersions.jsx`、`LedgerVersions.css`、`KnowledgeGraph.jsx`、`graphSpace.js`
- `tests/ledger-versions.test.js`、`tests/ledger-versions.browser.js`、`tests/knowledge-graph.test.js`、`tests/knowledge-graph.browser.js`、`tests/graph-space.test.js`、`tests/agent-advice.browser.js`
- 仅在 v2 图谱接入直接造成 Agent Advice UI 回归时，可最小修改 `client/src/AgentAdvice.jsx`、`client/src/AgentAdvice.css`；不得改写 Agent Advice 的 provider、提示词、模型选择或服务端行为
- 新增 Worker B 专属隔离测试（建议 `tests/ledger-workflow-v2.test.js`、`tests/ledger-workflow-v2.browser.js`）；新增文件名先告知 Supervisor。

**只读共享：**

- `docs/architecture/ledger-contract-v2.md`、`tests/ledger-fixtures.js`
- `scripts/ledger-sync.mjs`、`shared/directives.js`、`shared/ledger-version-contract.js`、`shared/ledger-diff.js`
- Worker A 的 `tests/ledger-sync*`、`tests/ledger-input*`
- `package.json`、`package-lock.json` 与 Worker A/C 边界文件

契约、公共 fixture、依赖和测试脚本由 Supervisor 管理。需要改接口或共享 fixture 时先提建议，由 Supervisor 集中修改并通知 A/C。

## 禁止操作

- 不读取、复制、提交真实台账正文或读取 `.env`/凭据。
- 不调用真实 GitHub、模型、AWS 或生产数据库；不创建/修改部署和调度配置。
- 不改现有审批角色、审批路线或最终批准逻辑；不把原版浏览变成写入。
- 不自动批准、不合并新版本进旧 workspace、不删除退役 directive 的历史/批准记录。
- 不通过 query 参数授予项目权限，不以同 ID 跨项目连接图谱节点。
- 不修改 Worker A 文件、package 文件、其他 Worktree 或 branch；不 push。

## 测试要求

所有测试使用全虚构 fixture、mock catalog/API 与临时数据目录。覆盖三 API 的认证、授权、非法/不存在 ID、跨项目拒绝、同项目 diff、分页/校验；版本切换、四类 diff、加载/错误状态；相同确认幂等创建 workspace；不同版本独立 workspace；旧 core/审批事件完全不变；旧状态迁移幂等且失败回退。浏览器使用可访问 name/role selectors，验证键盘交互及 517/1000 条加载、过滤和图谱渲染链路。验证 Agent Advice 图谱入口仍使用原有只读请求/证据范围、取消行为和人工审批边界；优先扩展现有 `tests/agent-advice.browser.js`，使用 mock，不调用外部模型。

```sh
node --test tests/ledger-versions.test.js tests/knowledge-graph.test.js tests/graph-space.test.js tests/ledger-workflow-v2.test.js
npm test
npm run build
npm run test:graph:browser
npm run test:ledger:browser
npm run test:agent:browser
```

浏览器测试不连接上游/模型/云服务；使用临时服务与 `tests/ledger-fixtures.js`。记录 517/1000 条请求、图谱初次渲染和交互耗时/内存，SLO 由负责人批准后再据此设门槛。

## 验收条件

- 未授权/未映射/混合项目数据不可被列表、详情、diff、图谱或审批访问；错误不泄露其他项目存在性。
- 图谱节点可追溯至 `(projectId, versionId, directiveId)` 与 immutable snapshot；修改只进入该版本的新 workspace。
- 重复确认返回同一 workspace；不同版本创建不同 workspace；旧 core、批准和事件数据在测试前后逐字段不变。
- v1 遗留只读并按契约迁移；未知映射不自动补值。所有已有审批规则保持原样。
- API/界面针对 517 与 1000 条不静默截断，加载失败不展示为完整图；全套单测、浏览器测试和 build 通过。
- 不越过文件边界；需要共享更改由 Supervisor 处理。

## 完成报告格式

提交 SHA；改动文件；API 请求/响应契约及错误码；授权与 workspace 迁移说明；测试命令和通过/失败/跳过；517/1000 每层实测；旧审批数据不变证据；对 A 契约的偏差/依赖；风险与待决事项。报告中不得包含真实台账、个人信息或凭据。
