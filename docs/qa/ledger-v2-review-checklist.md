# Ledger v2 审查清单（正式阶段使用）

目标 commit：`__________`　审查人：____　日期：____　状态：未开始（准备阶段仅模板）
每项记：通过/失败/跳过 + 文件:函数 + 证据（命令/结果）；结论标注 [事实]/[推断]/[待决]。

## A. Git 与树
- [ ] `git rev-parse HEAD` 等于目标 SHA，`git status --porcelain` 为空
- [ ] 变更文件均在 A/B 各自边界内；无 `package.json`/`package-lock.json` 改动
- [ ] 无真实台账新增/修改（`resources/ledgers/**`、`docs/expert_directives.json`）、无 `.env`、凭据、备份、patch、副本
- [ ] 无新增/启用的 GitHub Actions schedule、launchd、Docker/ECS 变更进入候选树
- [ ] 无超出授权的 push/merge 痕迹

## B. 契约一致性（§2–§3）
- [ ] 规范序列化：键递归排序、数组保序、去 BOM、不规范化字符串
- [ ] `contentSha256` 与 `sha256` 均校验且用途区分
- [ ] 版本 ID 格式、`projectKey12` 来源、`capturedAt` 不入 ID
- [ ] manifest：`additionalProperties:false`、未知 schemaVersion 拒绝、latest=首项、sequence 连续、ID 全局唯一、snapshotKey 正则与根内解析、`catalogHash` 排除自身
- [ ] 与契约的偏差已逐条记录

## C. v1 只读兼容（§4）
- [ ] v1 目录/快照无写入（前后哈希相同）；v2 仅写 `resources/ledgers/v2/`
- [ ] `/api/ledger-versions*` 响应形状未变；损坏 v1 fail closed 不自动修复
- [ ] 无自动 v1→v2 转换、无伪造 `capturedAt`、无跨 schema diff、无旧审批自动绑定

## D. 映射与项目隔离（§6）
- [ ] 缺失/未知/空/重复/歧义映射整批拒绝，无部分发布
- [ ] 不用项目名、directive ID、query、单项目环境推断；无临时/硬编码映射
- [ ] 混合项目在分区前拒绝；snapshot 仅单一内部项目；全局属性不被复制
- [ ] API 项目来自认证上下文；query 不授权；未授权/不存在同一 404 形态；不泄露存在性、映射、路径、token、正文
- [ ] 图谱不以同 ID 跨项目合并

## E. Diff（§5）
- [ ] 同项目双版本校验；缺失/重复 ID 使版本无效
- [ ] added/removed 完整 record；modified 分正文与属性；presence wrapper；数组顺序变更为属性变化
- [ ] 排序稳定；counts=数组长度；输出可重算；无写副作用

## F. A↔B 接口
- [ ] B 仅消费 `LedgerVersionStore`/manifest/diff；未复制 A 的 parser/同步器/diff 算法
- [ ] API 路径与字段符合 §7（白名单、分页上限、cursor 绑定、400/404）
- [ ] mock 与真实 A 输出同形

## G. 工作副本与历史审批保护（§8）
- [ ] 需 `confirm:true`+`idempotencyKey`；`(projectId,sourceVersionId)` 唯一；重复返回同一副本；不同版本独立
- [ ] 副本复制数据，不复用可变 card/core
- [ ] 不自动批准、不自动创建 core、不覆盖批准知识；不删除退役 directive 历史
- [ ] core snapshot、批准人/时间、审批事件、退回记录前后逐字段相同（附 diff 证据）
- [ ] 迁移加法式、幂等、迁移前备份、失败原子回退；`ledgerBaseline` 只读；无法验证归属的旧副本保持原样
- [ ] 角色/路由/最终批准规则未改（`shared/domain.js`、`server/index.js` diff）；未新增角色

## H. 存储、并发与恢复（§11–§12）
- [ ] 快照不可覆盖写（fsync、校验）；最后原子替换 manifest；CAS 校验 `expectedHash`
- [ ] 锁：第二写入者 busy；stale 锁需证明 owner 不存在；不确定则 fail closed
- [ ] 验收计划 §4 全部注入后：活动 manifest 字节不变、snapshot 不变、sequence 未占用、日志无正文/token
- [ ] 孤儿临时文件仅持锁清理；被引用 snapshot 永不删/覆盖
- [ ] 回滚仅显式授权并保留事件

## I. 图谱追溯（§9）
- [ ] 复合身份与必备字段；点击溯源到 snapshot record
- [ ] 原版只读；编辑只入工作副本
- [ ] 删除/修改状态来自 diff，不删旧节点引用
- [ ] 加载中/失败不显示为完整图

## J. 容量（§10）
- [ ] 500/501/517/1000 各层 count 相等，无静默截断；条数与字节上限（含 1 MiB）各层一致
- [ ] 1000 含等量增/删/正文改/属性改、最大字段值、混合项目拒绝；原快照字节前后一致
- [ ] 记录 wall/heap/字节/请求大小/DOM 与节点数/交互阻塞；2000 标“探索性”
- [ ] 写明 SLO 待批准，未宣称 SLA 合格

## K. Agent Advice 兼容
- [ ] 图谱入口仍走原只读请求与证据范围；取消与人工审批边界未变
- [ ] provider、提示词、模型选择、服务端 advice 无 diff；`AgentAdvice.jsx/css` 若改仅限最小回归修复
- [ ] 测试用 mock，无外部模型调用

## L. 调度与发布（§1）
- [ ] 同步器无内置计划任务；Orca Automations 为唯一入口（只读检查，不触发）
- [ ] `ledger-daily.yml`、launchd plist 未启用且不在候选树
- [ ] 应用发布与数据更新分离；`sync-and-deploy-ledgers.sh`、`ledger-sync-deploy.mjs` 未被纳入
- [ ] Docker 构建上下文不含 `resources/ledgers`（未证明前不 build）

## M. 测试执行
- [ ] 验收计划 §7 全部命令已执行；通过/失败/跳过数已记录；环境阻塞（EPERM/Chromium sandbox）如实记录，不跳过
- [ ] 每个失败含最小复现、影响范围、责任 Worker、文件/函数

## N. 结论
- [ ] 事实/推断/待决已区分；未解决隔离/安全问题数：__；go / no-go：__；理由：__
