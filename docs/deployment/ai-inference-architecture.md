# AI 推理部署选项（设计审查稿）

状态：仅架构与成本规划，不包含实现、AWS 调用、模型开通或供应商批准。ABKP 基础 ledger 同步、版本浏览、修正和审批不依赖 AI；AI 只能给人工复核建议，不能改原始 ledger 或形成审批结果。真实 ledger 正文未获批准前不得发送外部模型。

## 月度成本情景：Bedrock 东京按需调用

**价格核对日期：2026-12-21。** AWS Bedrock 价目表当前将 Kimi K2 Thinking 的东京列价为每 1M input tokens **$0.73**、每 1M output tokens **$3.03**；该模型在东京可用性由价目区域列表确认。此处选用它作为可复算的 Tokio-listed 例子，不代表 ABKP 已选型或已确认日语设计知识准确度。Bedrock Claude Haiku 4.5 的 model card 显示东京 `bedrock-runtime` 支持 Japan Geo profile、无 in-region runtime；没有在公开 AWS 价目页核实到对应 Haiku 东京单价，因此不拿它计算。

**代码调用结构（源码事实）：** Direct 为 1 次调用；MemGPT 每轮一次 action/read 调用、最多 2 轮，若未提前回答则再调用 final，预算上限 3 次；GA 一次 reflection + 一次 final，reflection schema 无效时可能再调用一次 repair，因此通常 2 次、异常修复路径 3 次。GA 本地排名不调用模型。代码为各 stage 设置 output token 上限/模式限制，但没有固定 input-token 数或固定平均 output-token 数；因此下表的 tokens 是估算模型，不是从当前运行 telemetry 得出的承诺。

预算假设（每分析一次）：Direct 8,000 input / 1,200 output；MemGPT 三个阶段预算为 action/read-1 3,000 / 100、action/read-2 10,000 / 100、final 10,000 / 900，合计 3 calls、23,000 / 1,100；GA reflection 9,000 / 400 加 final 10,000 / 1,000，合计常见 2 calls、19,000 / 1,400。All-three 是三个方法各执行一次：6 常见 calls、50,000 / 3,700 tokens；若 GA schema repair 触发，则最多 7 calls，另加 repair 的实际 input/output tokens（下列费用未计 repair）。这些 prompt/token 预算取自发布估算假设；生产决策应以 provider usage 计数校准。30 天/月，不计 cache、失败重试、税费或折扣。公式：`USD = analyses/day × 30 × (input_tokens × 0.73 + output_tokens × 3.03) / 1,000,000`。

JPY 按日本银行 2026-12-18 17:00 JST USD/JPY 买卖中间价区间 161.13–161.15 的中点 **¥161.14 / $1** 换算；取值日是最近发布的工作日。数字四舍五入到美分及日元整数。

| 分析/天 | Direct calls/分析 | Direct tokens/分析 (in/out) | Direct 月 tokens (in/out) | USD/月 | JPY/月 | All-three calls/分析 | All-three tokens/分析 (in/out) | All-three 月 tokens (in/out) | USD/月 | JPY/月 |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 10 | 1 | 8,000 / 1,200 | 2.4M / 0.36M | $2.84 | ¥458 | 6 typical | 50,000 / 3,700 | 15M / 1.11M | $14.31 | ¥2,306 |
| 50 | 1 | 8,000 / 1,200 | 12M / 1.8M | $14.21 | ¥2,290 | 6 typical | 50,000 / 3,700 | 75M / 5.55M | $71.57 | ¥11,532 |
| 100 | 1 | 8,000 / 1,200 | 24M / 3.6M | $28.43 | ¥4,581 | 6 typical | 50,000 / 3,700 | 150M / 11.1M | $143.13 | ¥23,064 |

### 固定/外围费用（不含在上表）

- **PrivateLink interface endpoint：** 按 endpoint ENI × AZ 数 × 730 小时/月 × Tokyo 当前每 AZ-hour 价 + GB data processing 计费。此任务没有核验东京当日单价、现有 endpoint 或流量，故金额记为未知；若要给情景，可在后续批准前从 [AWS PrivateLink pricing](https://aws.amazon.com/privatelink/pricing/) 录入实际 Region 费率。Bedrock runtime、Secrets Manager、CloudWatch Logs endpoint 如都需要私网访问，应分别计数，不假定已经存在。
- **Bedrock invocation content logging：** 设计默认关闭；因此本文该项估算为 $0 增量。CloudTrail / 应用日志的事件量、CloudWatch ingestion/storage/retention 单价及预算尚未确认，成本为未知且独立于模型 token 费用。
- **ECS/Fargate、ALB、NAT、Supabase、互联网/跨 AZ 数据传输、存储与备份：** 非 AI inference 固定运行费，不在表内；不得将其误算为 $0。

## 方案比较

| 方案 | 适用条件与数据路径 | 成本规划 | 当前建议 |
|---|---|---|---|
| A. Amazon Bedrock 托管推理 | ECS 后端以 task role 调用 Bedrock Runtime；仅发送经授权、最小化的当前记录与必要证据。东京 Kimi K2 Thinking 是上述公开价格示例；其它模型价格和路由要另查。 | 上表为 tokyo-listed Kimi K2 Thinking token 情景。PrivateLink、CloudWatch、流量及重试另计。 | 托管运维较少，但模型和真实数据处理需单独批准与日语合成评测。 |
| B. EC2 自托管 CPU/GPU | VPC 内推理节点；模型权重、磁盘、补丁、扩缩与监控由公司负责。 | SKU 未定，按需费用公式为 `instance hourly price × running hours`，另加 EBS、网络、日志和运维。先以东京 EC2 计算器报价和吞吐实测，不沿用无 SKU 的价格猜测。 | 仅在数据边界和运维能力满足时评估。 |
| C. 公司内部推理服务 | ECS 后端经公司网络到内部 gateway；需确认租户隔离、可用性、驻留、子处理方和日志政策。 | 合同/chargeback、网络与支持成本未提供，保持未知。 | 需公司服务 owner 与数据治理批准。 |
| D. AI-disabled ECS | 不配置 provider、不调用模型，保留现有人工流程。 | 增量推理和推理网络费用为 $0；既有 ECS、Supabase、入口和日志费用仍发生。 | 当前安全默认值。 |

## 数据流、安全与控制

1. 先按认证服务端 `internalProjectId` 授权，再构造提示；`sourceProjectId` 和界面筛选不授予访问权。缺映射/未授权拒绝。发送内容仅限用户请求所需的获准记录、证据与上下文，不能传整份台账或其他项目。
2. 模型输出是未可信建议。服务端校验 schema、引用和长度；保持人工确认与原有审批角色。取消、超时、节流、无效输出、调用结果未知都不得自动重复为可能重复扣费的并行调用。
3. Bedrock：应用调用用 ECS task role 限定到批准的 `bedrock:InvokeModel` 资源/profile；不要将 Bedrock 权限放入 task execution role。执行角色只用于镜像拉取、日志投递和 task definition 引用 secrets 等启动功能。不要使用长效 access key。
4. 私网：优先评估 `com.amazonaws.<region>.bedrock-runtime` interface VPC endpoint/PrivateLink、private DNS、443 仅允许应用任务安全组；核验 endpoint policy 与 profile 目标区域。PrivateLink 保护网络路径，但不会改变跨区域 profile 的推理目的地。不开新 endpoint 或 NAT，除非另行批准并核价。
5. 密钥：Supabase/SMTP 凭据由 Secrets Manager 或批准的参数服务注入；限制执行角色读取到具体 secret ARN，需要客户管理 KMS key 时才授予对应解密权限。禁止放进 Docker build args、镜像、Git、浏览器 `VITE_*` 或普通日志。
6. 日志：默认不启用 Bedrock invocation content logging。AWS 文档说明启用后可记录完整 request/response body；如有明确业务理由，先审批日志目标、加密、保留、访问者和删除流程。应用日志只留 correlation ID、脱敏 actor/project 标识、阶段、模型/profile、token 数、耗时、错误类别和重试数；不记 prompt、响应正文、ledger 片段或 secrets。保留 CloudTrail 作为 API 审计。
7. 故障：限速、预算告警、最大 token、有限 retry/backoff、deadline、熔断与 AI kill switch；模型不可用时保留人工流程。Spot/任务替换不得自动重跑结果不确定的请求。ECS circuit breaker 与健康检查可处理服务部署失败，但不证明模型/API/业务正确。

## 日文能力与地理限制

Bedrock 模型选择必须以 AWS 当前 model card 与 Regional availability 表为准，并用虚构日文设计知识做准确度、证据引用、拒答、prompt injection 与项目边界评估。日语输入输出支持不代表能可靠理解 ABKP 特有术语，也不替代负责人验收。东京 Kimi K2 Thinking 的公开列价及 Haiku 4.5 的公开 Japan Geo profile 可用性已按上文页面核对；账户级 model access、配额与路由仍未查询。不要推断所有模型都支持东京 in-region。AWS 文档显示模型支持矩阵按 endpoint/profile 划分，Japan 地理 profile 会限制在 Japan geography，但可能路由到东京/大阪。

## 审批项

- 模型/提供方、区域与 profile 目的地、训练/保留条款、数据分类和允许发送的字段。
- 日语合成评测集、证据引用阈值、错误/拒答门槛、人工复核流程。
- ECS task role 资源策略、VPC/PrivateLink、endpoint policy、秘密读取范围、日志/CloudTrail 保留与告警。
- 日/月预算上限、token/调用限制、重试策略、服务 owner、升级与回滚负责人。

## 官方参考

- [Amazon Bedrock pricing](https://aws.amazon.com/bedrock/pricing/) (Tokyo Kimi K2 Thinking rates checked 2026-12-21)
- [Claude Haiku 4.5 model card](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-haiku-4-5.html) (endpoint/profile facts checked 2026-12-21)
- [Bank of Japan Foreign Exchange Rates, Dec. 18, 2026](https://www.boj.or.jp/en/statistics/market/forex/fxdaily/fxlist/fx261218.pdf) (17:00 JST midpoint used: USD 1 = JPY 161.14)
- [Bedrock model and Region compatibility](https://docs.aws.amazon.com/bedrock/latest/userguide/models-region-compatibility.html)
- [Inference profile supported Regions](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-support.html)
- [Bedrock data protection](https://docs.aws.amazon.com/bedrock/latest/userguide/data-protection.html)
- [Bedrock invocation logging](https://docs.aws.amazon.com/bedrock/latest/userguide/model-invocation-logging.html)
- [Bedrock CloudTrail logging](https://docs.aws.amazon.com/bedrock/latest/userguide/logging-using-cloudtrail.html)
- [Bedrock VPC interface endpoints](https://docs.aws.amazon.com/bedrock/latest/userguide/vpc-interface-endpoints.html)
- [ECS task role](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-iam-roles.html) and [task execution role](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_execution_IAM_role.html)
- [EC2 On-Demand pricing](https://aws.amazon.com/ec2/pricing/on-demand/) and [accelerated instance families](https://aws.amazon.com/ec2/instance-types/accelerated-computing/)
- [Fargate Spot behavior and interruptions](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-capacity-providers.html)
