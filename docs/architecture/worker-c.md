# Worker C：独立审查、集成测试与发布前检查

本任务书可分两阶段独立使用。准备阶段可在 A/B 开发期间完成验收计划和审查清单；正式集成阶段必须针对 A、B 整合后的明确 commit。审查目标 commit 必须写入报告；不得依赖主 Worktree 中未提交报告、patch 或本机数据。契约以 `docs/architecture/ledger-contract-v2.md` 为准。

## 目标

独立检查 A/B 对接口、项目隔离、版本不可变性、恢复与审批历史保护的实现；运行隔离的集成/浏览器/容量测试；检查 Agent Advice 与既有人工审批规则兼容；提交发布前风险结论。开发期间可先准备验收矩阵、容量测试方案和测试数据范围；在 A/B 集成 commit 可用前不得声称集成验收通过。C 不代替 A/B 实现，也不自行修改产品代码。

## 接口依赖

- 输入：A/B 已集成 commit、冻结契约、随 commit 提交的测试和脚本。
- 依赖 `LedgerVersionStore`、manifest v2、diff 对象及版本 API。先核对实际响应与契约，不以任务书中的预期代替源码。
- 测试环境只用 synthetic fixture、mock fetch、临时目录与本地服务；所有同步请求必须注入 mock。
- Orca Automations 是唯一计划调度入口。C 只检查定时入口状态，不触发 automation、GitHub Actions、launchd 或真实同步。

## 修改范围

**允许：**

- 只读检查所有应用源码、任务书、manifest/API 与 Git 差异。
- 执行既有测试/构建；创建并清理系统临时目录中的测试产物。
- 在 C 自己的 Worktree 中新增/修改 `docs/qa/**` 审查计划、测试矩阵和审查报告；可新增纯测试用例至 `tests/integration/ledger-v2/**`，但不得修改已有产品测试来降低覆盖。

**只读共享且禁止编辑：**全部 `client/**`、`server/**`、`shared/**`、`scripts/**`、`package.json`、`package-lock.json`、现有产品测试、契约与 Worker 任务书。C 不提交产品代码、不修改产品修复、不改其它 Worktree。发现问题时给出精确文件/函数/复现步骤，由 Supervisor 分派修复后再复验。

产品源码、公共契约、依赖文件及 A/B Worktree 始终只读。C 的任何测试新增限于 `tests/integration/ledger-v2/**`；测试报告可放 `docs/qa/**`，不得产生产品功能实现或部署配置变更。

## 禁止操作

- 不读取真实台账正文、`.env` 或真实凭据；不把项目数据发送给外部模型/第三方服务。
- 不连接真实上游 GitHub、Ollama、AWS、生产数据库；不部署、不 push、不发布。
- 不触发计划任务，不改变 branch、index、工作区源码或其他 Worker Worktree。
- 不因失败删除断言、跳过测试或降低容量覆盖。

## 测试与审查要求

### 准备阶段（可与 A/B 并行）

1. 基于冻结契约建立需求→测试→证据验收矩阵，覆盖 API、版本历史、项目隔离、审批保护、Agent Advice 兼容与失败恢复。
2. 设计 500/501/517/1000/2000 合成数据全链路场景；2000 条仅探索性压力测量，不作为第一阶段门槛。
3. 检查主 Worktree 保留的部署文件清单和构建上下文风险；只在报告中记录，不读取 `.env`、真实台账或 credentials。

### 集成阶段（仅对 A+B 整合 commit）

1. 核对 commit、工作区 clean 状态、文件边界、契约版本和是否误含真实数据/密钥/运维配置。
2. 审查 v1/v2 reader、manifest/hash 校验、ID diff、project mapping fail-closed、API project scope、图谱 traceability、workspace 幂等及旧审批不变。
3. 在无 `.env` 的临时副本执行 `npm test`、`npm run build`、Knowledge Graph/Ledger Versions/Agent Advice 浏览器测试；同步测试只注入 mock，不执行实际 `npm run ledger:sync`。
4. 使用虚构数据覆盖 500、501、517、1000 条解析→映射→diff→存储→API→浏览器图谱全链路；记录数据体积、wall time、heap 峰值、分页、错误和截断行为。2000 条作探索性压力测量。未批准的性能 SLO 标记待负责人决定。
5. 注入无效 JSON、重复 ID、未知项目、跨项目 diff、缺失/篡改快照、锁冲突与写入中断，确认旧 latest 与审批记录保持一致。
6. 检查 Orca 为唯一计划调度入口；确认 GitHub Actions scheduled workflow 和 launchd 未启用。部署与数据同步是分开的；C 不进行发布操作。

## 验收条件

- 每项结论可关联到 commit、文件/函数、测试命令和实际结果；不虚构通过结果。
- 所有必须测试通过，或每个失败都有最小复现、影响范围、责任 Worker 和阻塞状态；未解决安全/隔离风险不得给出“可发布”。
- 候选发布树不含真实台账新增/修改、凭据、备份、patch、副本或未批准部署/调度文件。
- 验收报告明确区分事实、推断与负责人待决策项，并提供 go/no-go 建议。

## 完成报告格式

目标 commit SHA；Git/tree 风险；契约逐项通过/失败矩阵；测试命令及通过/失败/跳过；517/1000 性能测量；跨项目与审批保护证据；失败恢复结果；未解决问题（严重级别、责任人、文件位置）；发布 go/no-go 与理由。不要包含真实台账、个人信息、密钥或未公开数据。
