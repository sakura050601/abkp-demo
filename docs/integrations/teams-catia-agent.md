# Teams ↔ CATIA Agent 连携调查（草案）

状态：公开资料研究与本地合成数据 mock。Teams adapter 与 CATIA adapter 均未实现且保持 disabled；没有发起公司权限申请、Teams app 安装、webhook 创建或 CAD 调用。尚未联系 Teams 或 CATIA Agent；本文中的 CATIA Agent 能力和接口全部是**未确认假设**，不构成产品或权限决定。任何真实 adapter 都须等待公司授权、CATIA 对接方授权和接口确认。

## 调查结论

建议先把 Teams 当作用户交互和通知入口，把 ABKP 服务端作为请求记录、授权、审批、状态机和结果引用的权威端。候选流程为“用户提交结构化请求 → ABKP 服务端验证并保存草稿 → 现有授权角色人工审批 → 人工再次确认是否派发 → 已批准且确认的工作才交给未来获批的 CATIA 适配器 → Teams 只显示状态/安全引用”。不要把 Teams 消息或卡片回调视为审批凭证，也不要把卡片中的 `projectId` 当授权依据。Mock 中的 dispatcher 身份只是虚构演示字段；正式允许哪些角色执行最后确认，仍须由负责人确定且不得替代既有审批路由。

Teams Agent/Bot 与 CATIA Agent 是否能互发活动、CATIA Agent 是否有可调用 API、是否接受 CAD 参数、返回物格式、运行位置、身份模型、超时/取消语义均未知。公开 Microsoft 文档明确指出 Teams 不会把其他 agent/bot（包括 Workflows/Power Automate bot）编写的消息投递给当前 agent，即使配置 RSC；因此不能依赖 bot-to-bot 对话作为集成总线。用户或服务端的显式转交通道需要另行确认。

## 接口方向比较

| 方式 | 适合用途 | 身份/权限 | 主要限制与建议 |
| --- | --- | --- | --- |
| Teams Bot / Teams SDK | 交互式命令、卡片、线程内响应、通知 | Entra 应用身份；Bot Framework/Teams SDK 活动和会话；安装范围及租户策略 | 需安装 app；主动消息要求目标作用域已安装并有 conversation reference；不适合作为未确认 CATIA 接口的默认调用协议。bot-to-bot 消息不投递。 |
| Graph REST | 读取 Teams 资源或经授权地写消息/卡片；服务到服务集成 | Delegated 表示代表登录用户，权限同时受用户权限约束；Application/app-only 代表应用自身，通常范围更广且需管理员同意 | 采用最小权限；不要为单一通知引入读全部消息权限。Teams channel messages 的 delegated `ChannelMessage.Read.All` 需要管理员同意；app-only 权限需管理员同意。消息读取和回复是不同 API/权限。 |
| Power Automate / Teams Workflows | 低代码、用户配置的触发器或卡片响应流程 | Flow 连接与所有者；Teams webhook trigger 可限定匿名/租户用户/允许用户 | 流程绑定所有者而不是 Team/Channel，需共同所有者和运行连续性安排。现有连接器 action 的能力/退役状态需在部署时再核实。适合已批准的用户流程，不应作为隐藏的无人审批 CAD 执行器。 |
| Incoming webhook | 外部系统推送单向通知 | 新式 Workflows webhook 是带 URL 的 POST 入口；URL 本身须作为凭据保护，也可限制允许调用者 | Office 365 Connector 型 incoming webhook 已于 2026-05 退役；新方案应是 Workflows webhook trigger。只适合单向通知；不能依赖它做线程回复或身份审批。本文不创建 webhook。 |
| 普通 HTTPS REST | ABKP 与 CATIA 服务的正式、可测试命令契约 | 服务身份令牌/证书或工作负载身份；服务端验证 audience、issuer、scope/role 与项目授权 | 若 CATIA Agent 暴露正式 API，这是建议的执行适配器候选；目前 endpoint、认证、幂等、版本、回调/轮询、错误模型完全待问，不能臆造。 |
| MCP | 一个 agent/client 调用暴露工具的协议 | 依 MCP server transport 与宿主配置进行认证/授权；工具仍须实施业务访问检查 | 适合明确工具边界和能力发现，不自动等于信任或审批。只有对方已支持且双方确认部署和 auth 后再评估。 |
| A2A | 不同 agent 之间发现能力、创建/跟踪任务、消息/产物 | 依 A2A server 的身份验证与部署配置；任务授权仍需业务层实现 | 适合真正独立的 agent-to-agent task lifecycle；当前没有证据表明 CATIA Agent 支持 A2A。Teams bot-to-bot 不投递问题不会由 A2A 自动解决，仍需单独可达的 A2A endpoint。 |

### 线程、回复和提及

- Teams channel message list 不包含 replies；需单独通过 message replies API 获取线程回复。通道/聊天线程回复与顶层消息是不同操作。
- Bot 可通过结构化 mention entity 识别被提及对象；不能只信任文本中的 `@name`。Teams agent 支持提及用户但不支持 `@everyone`。
- bot 主动发送需有效 conversation reference/ID；要向 team/channel 主动发消息，app 需先装到相应位置。消息回复应使用收到活动的 `serviceUrl`。
- 本原型不读取消息、不解析 mention、不加入线程、不发消息、不做 webhook 回调。

## 认证、授权与审批设计（建议，待负责人批准）

1. Teams 登录采用 Entra delegated sign-in，只请求实际交互所需的最少 delegated permission；若只提交表单，不请求 `ChannelMessage.Read.All`。如需 app-only 后台操作，单独注册服务身份并逐项管理员同意，优先证书/工作负载身份，绝不复用用户 token 或把 secret 放前端。
2. Teams/Flow 的身份只用于确认调用者。服务端从经过验证的现有会话中取得 `internalProjectId`、用户和现有角色；拒绝客户端自报项目、未知映射或跨项目请求。`sourceProjectId` 仅分类，不能授权。
3. 请求先保存为 `pending_approval`；审批沿用现有 ABKP 人工审批角色和路由。卡片 submit 仅是用户输入/确认信号，服务端重验权限、状态、requestId、幂等键及请求摘要。不可让 CATIA Agent 自批，也不可从审批 JSON 绕过现有审批记录。
4. 批准前不得进入执行队列；已审批请求绑定不可变请求摘要、来源知识版本 `ledgerVersion` 和审批事件。重新编辑需产生新修订并重新审批。`executionStatus` 与 `approvalStatus` 分开保存。
5. CATIA 适配器只接受服务端构造的已批准请求；验证 `internalProjectId`、允许格式/单位/范围、幂等 `requestId` 与结果关联。执行状态/错误经认证的服务端接口回传。`resultReference` 是经过项目授权检查的内部引用，不应是可公开访问 URL 或 CAD 正文。
6. 审计记录 actor、时间、请求摘要、审批事件、适配器/协议版本、状态变化及结果引用；日志不写访问 token、真实 CAD 内容、台账正文或附件。密钥由批准的密钥管理机制提供和轮换。

以上是建议设计，不代表已经存在上述 Entra app、服务端权限、审批角色配置或 CATIA API。

## 请求、结果与 Job 契约

JSON Schema 在 [`../../tools/teams-catia-mock/request.schema.json`](../../tools/teams-catia-mock/request.schema.json)，OpenAPI 3.1 契约在 [`../../tools/teams-catia-mock/openapi.json`](../../tools/teams-catia-mock/openapi.json)，纯合成请求与完整响应示例分别在 [`../../tools/teams-catia-mock/example-request.json`](../../tools/teams-catia-mock/example-request.json) 和 [`../../tools/teams-catia-mock/example-response.json`](../../tools/teams-catia-mock/example-response.json)。字段包括 `requestId`, `projectId`, `drawingType`, `partName`, `dimensions`, `units`, `material`, `tolerances`, `constraints`, `referenceKnowledgeIds`, `ledgerVersion`, `outputFormat`, `requestedBy`, `approvalStatus`, `dispatchConfirmationStatus`, `executionStatus`, `resultReference`。`jobId`, Job 状态、结果对象与事件历史在 API envelope 内表达。范围、单位目录、drawingType 和 outputFormat 都是 mock 占位值，须由负责人和 CATIA Agent 对接方确认后才能冻结。

### 生命周期与人工派发确认

| 动作 | `approvalStatus` | `dispatchConfirmationStatus` | `executionStatus` | 后果 |
| --- | --- | --- | --- | --- |
| 新请求 | `pending_approval` | `not_requested` | `awaiting_approval` | 只存草稿；不创建 Job，不调用任何外部系统。 |
| 现有审批角色批准 | `approved` | `awaiting_confirmation` | `awaiting_dispatch_confirmation` | 批准不是派发。等候单独的人类派发确认。 |
| 审批拒绝 | `rejected` | `not_requested` | `cancelled` | 不可派发。 |
| 人类派发确认 | `approved` | `confirmed` | `queued` | 仅在本地 mock 创建内存 Job；不是 CATIA 调用。 |
| 人类拒绝派发 | `approved` | `declined` | `cancelled` | 保留批准事件与拒绝派发事件；不创建 Job。 |
| Mock 结果注入 | `approved` | `confirmed` | `succeeded` / `failed` | 只通过本地 test hook 注入虚构 resultReference 或错误码。 |

请求变更应以新 requestId 产生新记录并重新走既有审批。`resultReference` 是授权后的内部引用占位符，不是下载 URL。Job 状态、结果引用和所有事件在 mock 进程重启时丢失。`running` 为未来协议保留状态；当前 mock 只在确认后创建 queued Job，随后由明确的 mock-only endpoint 结束。

### Mock API 与幂等

Mock API 仅绑定 `127.0.0.1`，没有真实登录、项目授权或身份认证，不可作为产品 API 发布或在非本机暴露。所有 POST 都需要 `Idempotency-Key`；key 按 method + path + key 隔离，8–100 个 ASCII 字母/数字/点/下划线/冒号/连字符。同 key + 规范化 JSON 相同，重放原 HTTP 状态和结果并附 `idempotentReplay: true`；同 key + 不同 body 返回 409。记录只在内存，服务重启后清空。requestId 仍用于业务关联，不代替幂等 key；换 key 后重复 requestId 但内容不同会冲突。

| 方法和路径 | 用途 |
| --- | --- |
| `GET /health` | 返回 synthetic-local-mock，并确认 Teams/CATIA adapter 均 disabled。 |
| `POST /requests` | 校验合成请求并存入内存。 |
| `GET /requests/{requestId}` | 读取 request 状态、事件和可能存在的 Job。 |
| `POST /requests/{requestId}/approval` | Mock 演示 approve/reject；生产必须复用现有人工审批角色和路由。 |
| `POST /requests/{requestId}/dispatch-confirmation` | 单独的人类派发确认；仅 confirm=true 会创建本地队列 Job。 |
| `GET /jobs/{jobId}` | 读取 mock Job。 |
| `POST /jobs/{jobId}/mock-result` | 本地测试注入虚构成功/失败结果；不是 CATIA 回调或结果读取端点。 |

### 本机启动和 curl 演示

无需安装依赖。终端一启动服务，固定绑定本机回环地址；另开终端按顺序运行 curl。端口可用 `TEAMS_CATIA_MOCK_PORT` 改为 1024–65535 之间的值。这里的确认与“结果”都是合成数据，仅用于验证 API 状态迁移。

```sh
node tools/teams-catia-mock/server.mjs
curl -sS http://127.0.0.1:4317/health
curl -i -X POST http://127.0.0.1:4317/requests \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: fixture-submit-001' \
  --data-binary @tools/teams-catia-mock/example-request.json
curl -i -X POST http://127.0.0.1:4317/requests/req-fixture-bracket-001/approval \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: fixture-approve-001' \
  -d '{"decision":"approve","actorId":"fictional-approver-ken"}'
curl -i -X POST http://127.0.0.1:4317/requests/req-fixture-bracket-001/dispatch-confirmation \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: fixture-dispatch-001' \
  -d '{"confirm":true,"actorId":"fictional-dispatcher-yui"}'
curl -i -X POST http://127.0.0.1:4317/jobs/fixture-bracket-001/mock-result \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: fixture-result-001' \
  -d '{"outcome":"succeeded","resultReference":"mock-result://fictional-project-cobalt/result-001"}'
curl -sS http://127.0.0.1:4317/requests/req-fixture-bracket-001
```

`node --test tools/teams-catia-mock/mock.test.mjs` exercises the same transitions over loopback HTTP and checks key replay/conflict. Stop the service with Ctrl-C. No product service, external endpoint, Teams tenant, Graph API, or CAD runtime is involved.

### Mermaid sequence

```mermaid
sequenceDiagram
    actor U as 使用者
    participant T as Teams UI（未连接）
    participant A as ABKP 服务端
    participant H as 现有人工审批
    participant C as CATIA Agent（接口未确认）
    U->>T: 填写结构化请求
    T->>A: 提交请求与登录会话
    A->>A: 校验 schema、身份、internalProjectId、幂等键
    A-->>T: requestId / pending_approval
    A->>H: 创建审批候选（复用现有审批路由）
    H->>A: 批准或拒绝并留下审计事件
    alt 已批准
        U->>A: 另行确认是否派发
        alt 人类确认派发
            Note over A,C: 生产 CATIA adapter 未实现且 disabled
            A->>C: 未来仅向经授权且认证的 adapter 提交
            C-->>A: executionStatus / resultReference（契约待确认）
        else 人类拒绝派发
            A->>A: 标记 cancelled，保留事件
        end
        A-->>T: 授权后的状态摘要
    else 被拒绝
        A-->>T: rejected 状态摘要
    end
```

## CATIA Agent 待确认问题（石塚さん）

1. CATIA Agent 的正式产品/服务边界、owner、当前可用环境和维护方式是什么？是否允许被 ABKP 集成调用？
2. 有没有受支持且稳定版本化的 API、MCP server 或 A2A endpoint？文档/测试环境在哪里？endpoint 是否只允许内网访问？
3. 支持的调用认证是什么（Entra/OAuth audience & scope、证书/工作负载身份、mTLS 等）？谁审批服务身份和权限？如何撤销/轮换？
4. 接口由 CATIA Agent 还是 ABKP 服务端定义 `projectId` 和用户身份？它如何接收内部授权边界，如何避免使用 `sourceProjectId` 作为授权？
5. 支持哪些 drawingType、尺寸字段/基准、单位、材料、容差和约束语法？数值范围、坐标/公差模型、必填组合、默认值在哪里定义？
6. 输入是否允许参考知识 ID/台账版本？如何校验引用存在、项目有权访问且版本不可变？能否只传 ID 而不发送知识正文？
7. `outputFormat` 支持的格式、附件大小和返回方式是什么？是否会写 CAD 文件到共享区？`resultReference` 的访问控制、保留期和删除语义是什么？
8. 是否有提交、查询、取消、超时、重试、幂等、并发/队列、错误分类和回调签名协议？执行中断时谁负责恢复？
9. CATIA Agent 是否会产生或调用外部 AI？请求、产物、日志和诊断分别存放哪里、保留多久、可否跨境/发给外部模型？
10. Teams 提交与反馈希望如何呈现？需要频道还是 1:1、线程回复、mention、Adaptive Card 输入或纯状态通知？谁是通知目标？
11. 哪些人能提交、审批、执行、查看结果？审批必须沿用 ABKP 当前角色时，是否允许在 Teams 显示审批卡片，且如何保证卡片不是授权事实来源？
12. 失败/撤回/重做如何处理？重新提交是否生成新 requestId 和新审批记录？旧结果和审批如何保留？

## 日本語：インターフェース確認チェックリスト

- [ ] CATIA Agent の正式な所有者、稼働環境、サポート窓口と利用許可を確認する。
- [ ] REST / MCP / A2A の対応方式、仕様書、バージョン、検証環境を確認する。
- [ ] 認証方式、audience、scope/role、証明書または workload identity、権限承認者、失効・ローテーション方法を確認する。
- [ ] サーバー側の `internalProjectId` 認可境界と、`sourceProjectId` を認可に使わないことを確認する。
- [ ] 図面種別、部品名、寸法・単位、材料、公差、制約の型・範囲・組合せを確認する。
- [ ] 参照知識 ID と `ledgerVersion` の扱い、本文を送る必要性、プロジェクト権限の再検証を確認する。
- [ ] 出力形式、成果物の保存場所、`resultReference` のアクセス制御・保持期間・削除方法を確認する。
- [ ] 冪等性、再試行、タイムアウト、キャンセル、状態照会、コールバック署名、エラー形式を確認する。
- [ ] 承認前の実行禁止、既存の ABKP 承認者・ルート・履歴を維持することを確認する。
- [ ] 監査ログ、機密情報の除外、外部 AI 利用有無、データ保存場所・保持期間を確認する。
- [ ] Teams の表示先、スレッド/返信/メンション、カード入力、通知対象、所有者不在時の Flow 運用を確認する。
- [ ] 本番接続・アプリ導入・webhook 作成・実 CAD 実行の承認プロセスを確認する。

## 日本語：石塚さんへの確認依頼文案（未送信）

石塚さん

Teams と CATIA Agent の連携可能性を調査しています。現時点では CATIA Agent の API、認証、入力仕様、成果物の保存先、承認フローはいずれも未確認です。実データや実 CAD を扱う前に、次の点をご教示いただけますか。

1. CATIA Agent が正式に提供する連携インターフェース（REST / MCP / A2A 等）と、仕様書・検証環境はありますか。
2. 認証方式、利用可能なプロジェクトの認可方法、実行権限の承認者はどなたでしょうか。
3. 図面種別、寸法・単位、材料、公差、制約、出力形式の正式なスキーマはありますか。
4. 参照知識 ID と台帳バージョンを受け取れますか。知識本文を外部へ送らずに参照できますか。
5. 実行の冪等性、状態照会、キャンセル、タイムアウト、再試行、エラー通知の仕様を教えてください。
6. 成果物はどこに保存され、結果参照の権限・保持期間・削除はどう管理されますか。
7. ABKP の既存の人手承認を維持したうえで、Teams には申請と状態通知だけを表示する案で問題ないでしょうか。
8. 接続テストや実行を始めるために必要な社内承認、担当者、データ取扱い条件を教えてください。

この文案は送信していません。回答をいただくまでは、連携方式・権限・本番動作を確定しません。

### 日本語：画面・カード表示案（すべて未送信）

**申請受付**

> 申請 `{{requestId}}` を受け付けました。状態は「承認待ち」です。承認されるまで CATIA Agent への派遣は行われません。

**承認後の派遣確認**

> 申請 `{{requestId}}` は承認済みです。派遣先・図面種別・出力形式を確認してください。「派遣を確定」を選ぶと、承認済み内容を変更せず実行依頼に進みます。内容を変更する場合は、申請を差し戻して再承認してください。

**派遣確認後**

> 申請 `{{requestId}}` の派遣を `{{confirmedBy}}` が `{{confirmedAt}}` に確定しました。現在は「実行待ち」です。これは状態通知であり、完了結果ではありません。

**完了通知**

> 申請 `{{requestId}}` が完了しました。結果参照: `{{authorizedResultReference}}`。参照先は ABKP のプロジェクト権限確認後に表示してください。

これらの文案は承認 UI・メッセージ送信を実装したものではありません。どの Teams scope、送信者、受信者、Adaptive Card action を使うかは、社内承認と Teams/CATIA 対向確認の後に決めます。

## 公式資料

- [Configure an agent to receive all messages in group chats and channels](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/conversations/channel-messages-for-bots-and-agents) — RSC と bot/agent 間メッセージ非配信。
- [Use threads in channels and one-on-one agent chats](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/conversations/agent-chat-threads) — thread/reply mode。
- [Channel and group conversation chat for agents](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/conversations/channel-and-group-conversations) — mentions と会話。
- [Send proactive messages](https://learn.microsoft.com/en-us/microsoftteams/platform/concepts/bots/bot-conversations/bots-conv-proactive) — app installation、conversation reference、proactive send。
- [List channel messages](https://learn.microsoft.com/en-us/graph/api/channel-list-messages?view=graph-rest-1.0) — channel message list/replies と least-privilege permission。
- [List message replies](https://learn.microsoft.com/en-us/graph/api/chatmessage-list-replies?view=graph-rest-1.0) — replies API。
- [Microsoft Graph permissions reference](https://learn.microsoft.com/en-us/graph/permissions-reference) — permission type、admin consent。
- [Authentication and authorization basics](https://learn.microsoft.com/en-us/graph/auth/auth-concepts) / [Get access without a user](https://learn.microsoft.com/en-us/graph/auth-v2-service) — delegated と app-only。
- [Build webhooks and connectors](https://learn.microsoft.com/en-us/microsoftteams/platform/webhooks-and-connectors/what-are-webhooks-and-connectors) / [Create Incoming Webhooks](https://learn.microsoft.com/en-us/microsoftteams/platform/webhooks-and-connectors/how-to/add-incoming-webhook) — 旧 Office 365 Connector retirement と Workflows webhook。
- [Microsoft Teams connector](https://learn.microsoft.com/en-us/connectors/teams/) / [Use Power Automate flows in Teams](https://learn.microsoft.com/en-us/power-automate/teams/overview) — connector actions / flow constraints。
- [Create flows that post adaptive cards](https://learn.microsoft.com/en-us/power-automate/create-adaptive-cards) / [Designing Adaptive Cards for Teams](https://learn.microsoft.com/en-us/microsoftteams/platform/task-modules-and-cards/cards/design-effective-cards) — card inputs and responsive design.
- [MCP authorization](https://modelcontextprotocol.io/specification/latest/basic/authorization) / [A2A protocol specification](https://a2a-protocol.org/latest/specification/) — protocol-level auth/task concepts; peer support remains unconfirmed.

## 実施範囲と制約

調査は公開資料のみ。Teams の channel/chat/API、CATIA Agent、実データ、外部 AI にはアクセスしていません。mock は `tools/teams-catia-mock/` に隔離し、Node.js 組み込み機能だけで動きます。製品 client/server/shared、認証、manifest、dependency は変更していません。

Mock の人間 actor ID はテスト専用の固定プレフィックスで、認証を実装していません。メモリ内保存、イベント時刻、仮の寸法/材料/出力形式、成功結果 URI はすべてデモ用です。OpenAPI の local mock 契約と将来の製品契約を混同しないでください。
