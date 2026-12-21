# AI 推理部署选项（设计审查稿）

状态：仅架构与成本规划，不包含实现、AWS 调用、模型开通或供应商批准。ABKP 基础 ledger 同步、版本浏览、修正和审批不依赖 AI；AI 只能给人工复核建议，不能改原始 ledger 或形成审批结果。真实 ledger 正文未获批准前不得发送外部模型。

## 方案比较

| 方案 | 适用条件与数据路径 | 成本规划（非报价） | 当前建议 |
|---|---|---|---|
| A. Amazon Bedrock 托管推理 | ECS 后端在已有批准网络中以 task role 调用 Bedrock Runtime；仅发送经授权、最小化的当前记录与必要证据。日本区域模型/推理 profile 按具体模型核对。 | 按模型输入/输出每百万 token 单价分别计费。示例假设每次 10k input + 1k output、每天 10–100 次、30 天，则月用量 3.3M–33M input 与 0.33M–3.3M output tokens；月费用 = 各 token 数 × 当前东京价格。另加 endpoint、日志、网络、重试费用。需在批准前用 AWS 定价页核实具体模型当前价格。 | 最少运维负担，优先评估；真实数据处理需数据负责人批准。日本 profile 可能跨东京/大阪，不等同单 AZ/单 Region。 |
| B. EC2 自托管 CPU/GPU | ECS/应用通过私有服务端点连接公司 VPC 内推理节点；模型权重、磁盘、补丁、扩缩、监控由公司负责。GPU SKU 和模型未定，需先测吞吐与内存。 | 规划式比较：常驻 CPU 小节点按约 $0.05–$0.30/小时假设，即 730 小时约 $37–$219/月；GPU 按 $0.7–$3/小时假设，即约 $511–$2,190/月。以上仅用于预算量级，不是东京报价；还需 EBS、网络、负载均衡、日志、备份、运维。SKU、区域容量和折扣需计算器核验。 | 只有数据不得离开公司批准边界且有运维能力时再评估。GPU 现货/Spot 中断会丢失在途请求。 |
| C. 公司内部推理服务 | ECS 后端走公司网络到内部 gateway；需确认 endpoint、认证、租户隔离、可用性、数据驻留、供应商子处理方和日志政策。 | 合同/内部 chargeback、网络、SRE、容量及支持成本未知；取得内部报价后才能比较。 | 需公司服务 owner 与数据治理负责人书面批准。 |
| D. AI-disabled ECS | 不配置 AI provider，不做模型请求；保留现有手动流程与核心 ledger 功能。 | 增量推理与推理网络成本为 $0；ECS、Supabase、入口与日志等既有应用成本继续存在。 | 当前安全默认值。 |

数字是情景输入，不代表 AWS/公司资源已存在。Bedrock 费用按实际模型、区域/profile、缓存、重试和合同价变化；EC2 费用按 SKU、操作系统、按需/承诺/Spot、区域和运行时变化。比较前记录实际吞吐、上下文大小、延迟、并发与日调用量；不得用假设代替测量。

## 数据流、安全与控制

1. 先按认证服务端 `internalProjectId` 授权，再构造提示；`sourceProjectId` 和界面筛选不授予访问权。缺映射/未授权拒绝。发送内容仅限用户请求所需的获准记录、证据与上下文，不能传整份台账或其他项目。
2. 模型输出是未可信建议。服务端校验 schema、引用和长度；保持人工确认与原有审批角色。取消、超时、节流、无效输出、调用结果未知都不得自动重复为可能重复扣费的并行调用。
3. Bedrock：应用调用用 ECS task role 限定到批准的 `bedrock:InvokeModel` 资源/profile；不要将 Bedrock 权限放入 task execution role。执行角色只用于镜像拉取、日志投递和 task definition 引用 secrets 等启动功能。不要使用长效 access key。
4. 私网：优先评估 `com.amazonaws.<region>.bedrock-runtime` interface VPC endpoint/PrivateLink、private DNS、443 仅允许应用任务安全组；核验 endpoint policy 与 profile 目标区域。PrivateLink 保护网络路径，但不会改变跨区域 profile 的推理目的地。不开新 endpoint 或 NAT，除非另行批准并核价。
5. 密钥：Supabase/SMTP 凭据由 Secrets Manager 或批准的参数服务注入；限制执行角色读取到具体 secret ARN，需要客户管理 KMS key 时才授予对应解密权限。禁止放进 Docker build args、镜像、Git、浏览器 `VITE_*` 或普通日志。
6. 日志：默认不启用 Bedrock invocation content logging。AWS 文档说明启用后可记录完整 request/response body；如有明确业务理由，先审批日志目标、加密、保留、访问者和删除流程。应用日志只留 correlation ID、脱敏 actor/project 标识、阶段、模型/profile、token 数、耗时、错误类别和重试数；不记 prompt、响应正文、ledger 片段或 secrets。保留 CloudTrail 作为 API 审计。
7. 故障：限速、预算告警、最大 token、有限 retry/backoff、deadline、熔断与 AI kill switch；模型不可用时保留人工流程。Spot/任务替换不得自动重跑结果不确定的请求。ECS circuit breaker 与健康检查可处理服务部署失败，但不证明模型/API/业务正确。

## 日文能力与地理限制

Bedrock 模型选择必须以 AWS 当前 model card 与 Regional availability 表为准，并用虚构日文设计知识做准确度、证据引用、拒答、prompt injection 与项目边界评估。日语输入输出支持不代表能可靠理解 ABKP 特有术语，也不替代负责人验收。东京的具体 model/profile、价格、配额和目的地区域在本任务中未通过账户查询核验；不要推断所有模型都支持东京 in-region。AWS 文档显示模型支持矩阵按 endpoint/profile 划分，Japan 地理 profile 会限制在 Japan geography，但可能路由到东京/大阪。

## 审批项

- 模型/提供方、区域与 profile 目的地、训练/保留条款、数据分类和允许发送的字段。
- 日语合成评测集、证据引用阈值、错误/拒答门槛、人工复核流程。
- ECS task role 资源策略、VPC/PrivateLink、endpoint policy、秘密读取范围、日志/CloudTrail 保留与告警。
- 日/月预算上限、token/调用限制、重试策略、服务 owner、升级与回滚负责人。

## 官方参考

- [Amazon Bedrock pricing](https://aws.amazon.com/bedrock/pricing/)
- [Bedrock model and Region compatibility](https://docs.aws.amazon.com/bedrock/latest/userguide/models-region-compatibility.html)
- [Inference profile supported Regions](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-support.html)
- [Bedrock data protection](https://docs.aws.amazon.com/bedrock/latest/userguide/data-protection.html)
- [Bedrock invocation logging](https://docs.aws.amazon.com/bedrock/latest/userguide/model-invocation-logging.html)
- [Bedrock CloudTrail logging](https://docs.aws.amazon.com/bedrock/latest/userguide/logging-using-cloudtrail.html)
- [Bedrock VPC interface endpoints](https://docs.aws.amazon.com/bedrock/latest/userguide/vpc-interface-endpoints.html)
- [ECS task role](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-iam-roles.html) and [task execution role](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_execution_IAM_role.html)
- [EC2 On-Demand pricing](https://aws.amazon.com/ec2/pricing/on-demand/) and [accelerated instance families](https://aws.amazon.com/ec2/instance-types/accelerated-computing/)
- [Fargate Spot behavior and interruptions](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-capacity-providers.html)
