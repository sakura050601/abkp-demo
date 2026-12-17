# 台账版本契约 v2

状态：并行开发冻结契约；本文件定义接口与安全约束，不表示 v2 已实现。业务映射未获负责人确认前，所有 v2 同步与读取默认拒绝。

## 1. 固定源、调度和发布边界

- 唯一上游：`abist-co-ltd/catia-agent-pipeline` 中的 `resources/expert_directives.json`，获取模式为 `fixed`。默认 ref 为 `main`；每次同步必须把 ref 解析为不可变 commit SHA，并记录源文件 blob SHA。
- 唯一计划调度入口：Orca Automations。同步器本身只提供可重复调用的命令/API，不内置计划任务。不得启用 GitHub Actions 定时 workflow 或 launchd 定时配置。
- 第一阶段目录存储为本机持久化版本目录。Docker/ECS 容器临时层不可作为版本存储。未来私有 S3 只实现同一 `LedgerVersionStore` 接口，不在此阶段连接或部署 AWS。
- 应用代码发布与台账数据更新分离。数据有变化只写入版本目录并更新 manifest；不因此重新部署应用。应用版本更新按独立发布流程处理。

## 2. 身份、哈希和版本号

对解析后的 JSON 做规范序列化：对象键递归排序、数组顺序保留、UTF-8 编码；BOM 去除，其他字符串和字段值不规范化。`contentSha256` 是该规范序列化的 SHA-256；`sha256` 是保存的原始快照字节 SHA-256。两者用途不同，均须校验。

版本序号在单一内部项目内从 1 单调递增。版本 ID 形式为 `lv2_<projectKey12>_<sequence8>_<contentHash16>`，其中 `projectKey12` 为内部项目 ID 的 SHA-256 前 12 位。ID 不是凭据，也不授予访问权。序号和哈希共同区分不同项目及内容回退后的新版本；`capturedAt` 不参与身份生成。

- 当前内容哈希等于该项目 `latestVersionId` 的内容哈希时，返回 `changed:false`，不得新增版本或改变审批数据。
- 内容发生变化时创建新序号和不可变快照；即使内容回到更早历史版本，也创建新的版本事件，不改写旧记录。
- 同一已提交 manifest 下重复执行必须幂等。并发写入由存储层原子锁/CAS 串行化；失败执行不得占用正式序号或移动 latest 指针。
- `capturedAt` 为 UTC RFC 3339 时间，表示该快照首次成功发布的时间，不表示上游文件的生成时间。

## 3. Manifest v2

每个字段均有固定语义；下列 JSON Schema 是线上格式骨架。JSON Schema 校验之外还必须实施后文的不变量、完整快照校验和授权检查。任何未知 schemaVersion 均拒绝读取或写入。

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "Ledger Catalog Manifest v2",
  "type": "object",
  "additionalProperties": false,
  "required": ["schemaVersion", "catalogHash", "source", "projects"],
  "properties": {
    "schemaVersion": { "const": 2 },
    "catalogHash": { "$ref": "#/$defs/sha256" },
    "source": {
      "type": "object", "additionalProperties": false,
      "required": ["repository", "path", "ref", "commitSha", "blobSha", "fetchedAt"],
      "properties": {
        "repository": { "const": "abist-co-ltd/catia-agent-pipeline" },
        "path": { "const": "resources/expert_directives.json" },
        "ref": { "type": "string", "minLength": 1, "maxLength": 255 },
        "commitSha": { "$ref": "#/$defs/gitSha" },
        "blobSha": { "$ref": "#/$defs/gitSha" },
        "fetchedAt": { "type": "string", "format": "date-time" }
      }
    },
    "projects": {
      "type": "array", "minItems": 1,
      "items": { "$ref": "#/$defs/project" }
    }
  },
  "$defs": {
    "sha256": { "type": "string", "pattern": "^[a-f0-9]{64}$" },
    "gitSha": { "type": "string", "pattern": "^(?:[a-f0-9]{40}|[a-f0-9]{64})$" },
    "safeId": { "type": "string", "minLength": 1, "maxLength": 120, "pattern": "^[A-Za-z0-9._-]+$" },
    "version": {
      "type": "object", "additionalProperties": false,
      "required": ["id", "sequence", "capturedAt", "sourceCommit", "sourceBlobSha", "contentSha256", "sha256", "directiveCount", "bytes", "snapshotKey"],
      "properties": {
        "id": { "type": "string", "pattern": "^lv2_[a-f0-9]{12}_[0-9]{8}_[a-f0-9]{16}$" },
        "sequence": { "type": "integer", "minimum": 1, "maximum": 99999999 },
        "capturedAt": { "type": "string", "format": "date-time" },
        "sourceCommit": { "$ref": "#/$defs/gitSha" },
        "sourceBlobSha": { "$ref": "#/$defs/gitSha" },
        "contentSha256": { "$ref": "#/$defs/sha256" },
        "sha256": { "$ref": "#/$defs/sha256" },
      "directiveCount": { "type": "integer", "minimum": 1 },
        "bytes": { "type": "integer", "minimum": 1 },
        "snapshotKey": { "type": "string", "pattern": "^snapshots/[A-Za-z0-9._-]+/lv2_[a-f0-9]{12}_[0-9]{8}_[a-f0-9]{16}\\.json$" }
      }
    },
    "project": {
      "type": "object", "additionalProperties": false,
      "required": ["projectId", "mappingRevision", "latestVersionId", "versions"],
      "properties": {
        "projectId": { "$ref": "#/$defs/safeId" },
        "mappingRevision": { "$ref": "#/$defs/sha256" },
        "latestVersionId": { "type": "string", "pattern": "^lv2_[a-f0-9]{12}_[0-9]{8}_[a-f0-9]{16}$" },
        "versions": { "type": "array", "minItems": 1, "maxItems": 10000, "items": { "$ref": "#/$defs/version" } }
      }
    }
  }
}
```

Manifest 示例（纯虚构值；文件位于 `resources/ledgers/v2/index.json`，snapshotKey 相对该 v2 目录）：

```json
{
  "schemaVersion": 2,
  "catalogHash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "source": {
    "repository": "abist-co-ltd/catia-agent-pipeline",
    "path": "resources/expert_directives.json",
    "ref": "main",
    "commitSha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "blobSha": "cccccccccccccccccccccccccccccccccccccccc",
    "fetchedAt": "2026-01-01T00:00:00.000Z"
  },
  "projects": [{
    "projectId": "fictional-project-a",
    "mappingRevision": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    "latestVersionId": "lv2_eeeeeeeeeeee_00000001_ffffffffffffffff",
    "versions": [{
      "id": "lv2_eeeeeeeeeeee_00000001_ffffffffffffffff",
      "sequence": 1,
      "capturedAt": "2026-01-01T00:00:00.000Z",
      "sourceCommit": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "sourceBlobSha": "cccccccccccccccccccccccccccccccccccccccc",
      "contentSha256": "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
      "sha256": "1111111111111111111111111111111111111111111111111111111111111111",
      "directiveCount": 1,
      "bytes": 256,
      "snapshotKey": "snapshots/eeeeeeeeeeee/lv2_eeeeeeeeeeee_00000001_ffffffffffffffff.json"
    }]
  }]
}
```

项目内版本按 `sequence` 递减排列；latest 必须等于第一条版本且存在于该项目。`projectId` 唯一，版本 ID 全 manifest 唯一，序号无重复并连续递增；snapshotKey 必须安全解析到存储根内。`catalogHash` 对排除自身字段后的规范 manifest 求 SHA-256。snapshot 写完且校验后才可原子提交 manifest/latest。

## 4. v1 兼容及迁移

现状已核实：当前同步器与 catalog 使用 `schemaVersion:1`，固定源版本含 `sequence`、`capturedAt`、`contentSha256` 等；parser 当前限制 500 条与 1 MiB。现有历史数据日期不得改称取得时间。

v1 目录 `resources/ledgers/index.json`、原快照和现有 `/api/ledger-versions`、`/api/ledger-versions/:id` 保持只读兼容，不能被 v2 写入覆盖。v2 在独立 `resources/ledgers/v2/` 目录和 `/api/v2/` 路由运行。未知/损坏 v1 manifest 或损坏快照一律 fail closed，不自动修复或丢弃历史。v1 历史不自动混入 v2 序号；项目映射获批前禁止 v1→v2 转换。获批后，迁移须由单独、可审计的工具执行：先校验 v1 manifest 全部快照及 SHA，再按已批准映射建立只读迁移引用/副本并校验，然后原子发布 v2 manifest；原 v1 目录和标识永久保留。无歧义映射或保留来源日期不可行时，继续只读保留 v1，不猜测、不提供跨 schema diff。

**不得**原位重写 v1 文件、复用日期伪造 `capturedAt`、修改旧版本 ID/哈希/来源 commit，或将旧审批记录自动绑定到推测的项目/版本。跨 v1/v2 差分和审批是否开放是负责人待决事项；默认关闭。

## 5. Directive 差分

差分范围必须是同一 `projectId` 的两个校验通过的版本。以 `directive.id` 唯一匹配；缺失/重复 ID 使版本无效。结果结构：

```json
{
  "schemaVersion": 2,
  "fromVersionId": "lv2_...",
  "toVersionId": "lv2_...",
  "counts": { "added": 1, "removed": 1, "modified": 1, "unchanged": 0 },
  "added": [{ "id": "fictional-new", "kind": "fact", "text": "虚构文本", "scope": "虚构范围", "source": "fixture", "topics": ["sample"] }],
  "removed": [{ "id": "fictional-old", "kind": "fact", "text": "虚构文本", "scope": "虚构范围", "source": "fixture", "topics": ["sample"] }],
  "modified": [{
    "id": "fictional-changed",
    "text": { "before": "旧虚构正文", "after": "新虚构正文" },
    "attributes": [{ "name": "scope", "before": { "present": true, "value": "旧范围" }, "after": { "present": true, "value": "新范围" } }]
  }],
  "unchanged": [{ "id": "fictional-same", "contentSha256": "2222222222222222222222222222222222222222222222222222222222222222" }]
}
```

`added`/`removed` 携带相应快照中的完整 record；`modified` 同时报告正文与属性，未变化的一类不输出该字段。属性为 `id` 以外的所有 schema 字段；presence wrapper 区分字段缺失、`null` 与空值。数组按原值比较，顺序变化是属性变化。`unchanged` 只携带 ID 和 record hash。各数组按 ID 字典序，attributes 按字段名排序；计数必须与数组长度一致。差分不写日志；接口响应只发给该项目已授权用户。

## 6. project_id 映射与授权

身份分为两层：`internalProjectId` 是服务端认证与访问控制边界；`sourceProjectId` 是上游项目分类。允许多个来源项目显式映射到同一个内部项目，但只有明确获批的 source allowlist 才可聚合。不得因映射、筛选器或“全部项目”界面自动扩大用户授权。

- 同步只接受 Supervisor 按负责人决定维护的显式映射 `sourceProjectId → internalProjectId`。source ID 缺失、未知、重复或未授权必须拒绝整个批次；多个不同 source ID 指向同一 internal ID 仅在聚合授权明确时允许。
- 不依据项目名称、directive ID 或用户 query 推断授权。映射配置不得从请求参数接受。未映射/未授权来源不得发布或由版本 API 返回。
- 原始上游记录中的 `project_id` 在解析、完整性校验之后映射为 API/规范化记录字段 `sourceProjectId`。真实原始 snapshot 保持原字节不变。该属性必须保留在版本中，供项目分类筛选；不得在转换中丢弃。
- 每个返回记录另带 `sourceProjectAttribution`，枚举 `source | inferred | unclassified`。当前台账的原始 `project_id` 为 `source`；历史辅助索引匹配为 `inferred`；缺少分类为 `unclassified`。该字段描述分类来源，绝不是授权凭据。
- 历史文件没有 `project_id` 时，允许使用独立 sidecar `resources/ledgers/metadata/historical-project-attribution.v1.json`，按 directive ID 关联已验证的新版本。sidecar 记录历史 raw SHA、用于匹配的 source commit/blob、匹配方法和命中项；未命中的记录视为 unclassified。Sidecar 不改写历史 JSON、不自动推断业务事实、不作为访问授权依据，API 不暴露其本机路径。
- API 从认证后的服务端上下文确定 internal project，并只读取该内部项目获批的 source allowlist。`sourceProjectId` 查询只可收窄结果；不在 allowlist 的过滤值统一拒绝/隐藏。版本详情与 diff 中的每条记录都必须属于当前授权内部项目。
- Manifest 的 `mappingRevision` 追踪批准配置版本，不作为访问凭据。无法确认顶层 `note`、`sources`、`kinds` 等元数据归属时，不复制到某一来源项目记录；若原始全局元数据不能安全保留，则保存在受限的原始来源归档并停止发布待负责人确认。

## 7. 版本 API

所有端点要求现有登录认证和项目授权；版本 ID 不是授权。响应不含本机路径、token 或内部映射配置。错误消息不得回显台账正文。

### `GET /api/v2/ledger-versions?limit=50&cursor=...`

返回当前授权项目的版本摘要，按 sequence 倒序分页，`limit` 缺省 50、上限 100。响应：`{ schemaVersion:2, latestVersionId, authorizedSourceProjects:[{sourceProjectId}], versions:[{id,sequence,capturedAt,sourceCommit,directiveCount,bytes,contentSha256,sourceProjectCount}], nextCursor }`。source 项目只来自该 internal 项目获批的 allowlist；没有已映射版本时返回空列表，不暴露其他项目。

### `GET /api/v2/ledger-versions/:versionId?cursor=...`

返回 `{ version, directives, nextCursor }`。directive 按原 snapshot 次序分页；可选 `sourceProjectId` 只筛选当前授权 internal project 中获准的来源；另以专用值选择 `unclassified`。默认每页最多 200 条、上限 1000；具体页大小可按资源配置调整，不得静默截断有效条目。cursor 与版本及筛选绑定。客户端须渐进读取所有匹配页；完整读取前 UI 应显示加载状态，不得显示局部图谱为完整图谱。每个 directive API 投影含 `sourceProjectId`（无分类时 `null`）和 `sourceProjectAttribution`。

### `GET /api/v2/ledger-diffs?fromVersionId=...&toVersionId=...`

返回第 5 节完整 diff。两 ID 必须存在、已校验且同一当前授权项目。参数缺失/格式错误为 400；不可见版本以统一 404 响应处理。差分计算不修改存储或审批状态。旧 `/api/ledger-versions*` 路由维持 v1 响应，除非另有经审批的弃用版本。

### `POST /api/v2/ledger-workspaces`

登录用户提交 `{ sourceVersionId, confirm:true, idempotencyKey }`。服务端从认证上下文取得项目及角色，重复 key/sourceVersion 返回既有工作副本；成功返回 `{ workspaceId, sourceVersionId, state, createdAt }`。缺少显式确认、未授权、跨项目或映射未就绪均拒绝。此接口不会批准工作副本。

## 8. 多版本审批副本

每个经用户明确确认的 source version 创建独立工作副本；只浏览原版不创建副本。建议持久结构：

```json
{
  "id": "workspace-fictional-001",
  "projectId": "fictional-project-a",
  "sourceVersionId": "lv2_...",
  "sourceContentSha256": "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
  "state": "draft",
  "createdAt": "2026-01-01T00:00:00.000Z",
  "createdBy": "fictional-user",
  "entries": [{ "directiveId": "fictional-001", "sourceRecordSha256": "2222222222222222222222222222222222222222222222222222222222222222", "cardId": "CARD-fixture", "state": "draft" }],
  "events": [{ "type": "created-from-ledger-version", "at": "2026-01-01T00:00:00.000Z", "actorId": "fictional-user" }]
}
```

存储约束：唯一键 `(projectId, sourceVersionId)`；重复确认返回已有工作副本；另一个 sourceVersion 创建另一个副本。复制而不复用可变 card/core 状态。现有 core snapshot、批准人、批准时间、审批事件、退回记录一律不改写。新版缺少旧 directive 只表示新版副本中不包含该项；不得删除旧审批知识。将 draft 提交审批仍遵守现有角色、路由和最终批准规则，不在 v2 中改变。

迁移为加法式、幂等。缺省 `ledgerWorkspaces` 可初始化为空；现有 `ledgerBaseline` 只可作为只读遗留引用。只有可验证且已批准的映射才能给旧工作副本补项目归属；无法验证则保持原样、不参与 v2 选择。迁移前保留原持久化副本/备份，失败时原子回退。禁止从新台账自动创建已批准 core 或自动覆盖任何批准知识。

## 9. 图谱追溯

每个图谱来源节点的稳定复合身份为 `(projectId, versionId, directiveId)`；跨版本比较显式连接 `fromVersionId` 和 `toVersionId`，同 ID 不跨项目合并。节点/详情至少带 `directiveId`、`versionId`、`projectId`、`sourceCommit`、`sourceRecordSha256`、`workspaceId?`。点击来源可定位到对应不可变 snapshot 的原始 record；编辑只发生在工作副本，原版只读。删除/修改状态来自 diff，不删除旧节点引用或审批溯源。

## 10. 容量验证

条目总数不是业务上限。移除固定 500 条和 1 MiB 限制；使用可配置字节、内存、请求和速率保护，超限明确失败且不得截断。不得把 517、1000 或其他测试规模定义为产品容量上限。Worker A/B 必须用合成数据覆盖 517 条，并设计并执行 1000 条全链路验证：生成 fixture → JSON 解析与 schema 校验 → ID 唯一性/项目分区 → diff → 不可变存储/manifest → 版本和 diff API（含分页）→ 前端状态与筛选 → 图谱布局/渲染。至少包含等量新增、删除、正文变化、属性变化、混合项目拒绝及最大字段值场景。不得使用真实台账或复制其正文。

记录每环节 wall time、heap 使用峰值、序列化字节数、请求/响应大小、图谱 DOM/节点数、交互是否阻塞、失败/超时/截断。至少对 500、501、517、1000 条规模断言无丢失并测量整条链路；这些数字是测试样本，不是上限。任何层不得静默截断。需要同时评估 schema、字节、API、存储和 UI 保护，不允许只放宽 parser。负责人尚未给出延迟/内存 SLO，因此测试报告须提供实测值并标成待批准门槛，不得虚构合格阈值。测试前后确认原快照字节一致。

## 11. 同步失败、并发与恢复

1. 固定 ref 一次解析成 commit；文件来自同一 commit，校验完整 JSON、schema、ID、映射、条数、字节和哈希。
2. 获取项目/目录锁或 CAS；第二个写入者返回 busy，不争抢 sequence。锁恢复必须证明 owner 不再运行并验证 lease；不确定时 fail closed。
3. 写临时 snapshot，flush/fsync，校验后以不可覆盖方式发布；完整 manifest 写入临时文件并原子替换活动指针。先完成所有快照，最后才更新指针。
4. 网络错误、401/403/404、速率限制、超时、截断 tree、无效 JSON、重复 ID、超容量、未知项目、manifest/SHA 损坏、磁盘不足、并发冲突都不得改变活动 manifest 或审批状态。日志只记错误类别、版本 ID 和 request correlation，不记正文/token。
5. 崩溃遗留的未引用临时文件可在锁定状态下清理；任何被活动/历史 manifest 引用的 snapshot 永不覆盖或删除。恢复先校验旧活动版本，不能从不完整目录推断 latest。
6. 回滚只允许显式授权地将活动引用指回某个已校验历史版本；保留所有版本与回滚事件，不删除失败版本审计信息。新版本未通过集成检查时不移动指针。

## 12. 存储抽象与当前非目标

Worker A 面向 `LedgerVersionStore`：`readManifest`、`putSnapshotImmutable(key, bytes, expectedSha256)`、`readSnapshot(key)`、`compareAndSwapManifest(expectedHash, nextManifest)`、`withProjectLock(projectId, fn)`。本机实现验证原子 rename、进程锁、权限和持久目录；未来 S3 适配器使用私有 bucket、对象版本/条件写和服务端授权实现同一语义。S3 policy、IAM、AWS 部署均后续单独评审。

本契约不实现同步、S3、审批新规则、project_id 业务映射或调度。当前仅冻结合作接口；未确认的映射及审批角色细节均是阻塞项，安全默认是拒绝或只读。
