<div align="center">

# ◈ SoMind

### One Mind. Many Agents.

**面向 Agent 的统一记忆、可信上下文与协作底座**

`L0 → L1 → L2` · `Hybrid Retrieval` · `Permission-aware Context` · `Model-independent Kernel`

[设计理念](#why-so-mind) · [核心架构](#architecture) · [快速开始](#quickstart) · [当前进展](#status)

</div>

---

## Why so-mind

当每个 Agent 都独立搜历史、读文档和拼 Prompt，组织的经验容易停留在各个会话里。换一个执行者，往往就要重新交接上下文。

**SoMind 的目标不是再造一个聊天缓存，而是让记忆成为 Agent 可以共享、追溯、授权和组合的基础设施。**

- **认知（Cognition）**：从原始证据沉淀到跨会话事实，再生成个人与项目画像。外部知识保持独立来源。
- **信任（Trust）**：权限与检索分离，来源与授权规则可解释。
- **组装（Assembly）**：按任务选择来源，融合检索，在 token 预算内形成上下文。
- **流转（Flow）**：未来让员工 Agent、云端 Agent、数字员工、Bot 和工作流使用同一个上下文契约，而不是为每种执行者维护独立的记忆系统。

## Architecture

```mermaid
flowchart TD
    A["员工 Agent"] --> B["Agent Brain · 统一上下文契约"]
    C["Cloud Agent"] --> B
    D["Bot / 数字员工 / Workflow"] --> B
    B --> F["agent · Facade"]
    F --> P["Identity & ACL"]
    F --> S["Distill & Profile"]
    F --> X["Recall Source & Context Assembly"]
    X --> P
    P --> M["mem · Kernel"]
    S --> M
    M --> R["FTS / Vector / Graph"]
    R --> H["Weighted RRF / Ranking"]
    M --> V[("SQLite / PostgreSQL")]
    M --> K["Layered Memory / Knowledge / Forget"]
    O["Scheduler · local prototype"] -. "Task / context contract" .-> B

    classDef brain fill:#141d36,stroke:#6489ff,color:#eef4ff,stroke-width:3px
    classDef core fill:#113d3a,stroke:#4ed1b7,color:#eefbf8
    classDef future fill:#423121,stroke:#f3b96a,color:#fff2df,stroke-dasharray:5 4
    class B,F brain
    class M,P,S,X,R,H,V,K core
    class O,D,C,A future
```

> 虚线与外部执行者表示接入愿景，不代表分布式调度链路已经完成。本分支的核心是 `@so-mind/mem`、`@so-mind/agent` 与 Python scheduler 本地原型。

### 01 · Cognition / 认知

```mermaid
flowchart LR
    subgraph Episodic["EPISODIC · 对话记忆"]
        L0["L0 · Evidence<br/>原始记录"] --> L1["L1 · Belief<br/>跨会话事实"]
        L1 --> L2["L2 · Projection<br/>个人 / 项目画像"]
        L2 -. "sourceIds" .-> L1
        L1 -. "sourceIds" .-> L0
    end
    subgraph Knowledge["KNOWLEDGE · 外部知识"]
        DOC["文档 / 规范 / 笔记"] --> CHUNK["结构化切分与版本"]
    end
    L0 --> RECALL["统一召回"]
    L1 --> RECALL
    L2 --> RECALL
    CHUNK --> RECALL
    classDef e fill:#24345b,stroke:#819dff,color:#f5f7ff
    classDef k fill:#16423c,stroke:#4ed1b7,color:#f1fff9
    class L0,L1,L2 e
    class DOC,CHUNK,RECALL k
```

| 机制 | 设计价值 |
| --- | --- |
| 证据、信念、投影分层 | 找到结论，也能沿来源回到证据；不会用摘要覆盖原话。 |
| 双轨记忆 | 对话沉淀与外部知识分别治理，在同一个召回系统内融合。 |
| 事实合并与历史 | 将模型的变更提案交给规则验证，支持跨会话更新与溯源。 |
| 结构感知知识 | 按文档、标题与章节检索，并支持来源引用。 |
| 主动遗忘 | 综合时效、重要度、矛盾、重复等信号，保留可解释的清理决策。 |

### 02 · Retrieval / 多路检索

全文、向量与图谱是互补的感知路径，而不是三套独立的记忆。

```mermaid
flowchart LR
    Q["Query"] --> RT["Query Routing"]
    RT --> F["Lexical · FTS"]
    RT --> V["Semantic · Vector"]
    RT --> G["Relations · Graph"]
    F --> R["Weighted RRF"]
    V --> R
    G --> R
    R --> K["Optional Rerank"]
    K --> ACL["Final ACL + Source Filter"]
    ACL --> TOP["Explainable Results"]
```

基于名次的融合（默认 RRF 常数 60）使不同检索分数无需直接比较：

$$
\operatorname{RRF}(d,q)=\sum_{r}\frac{w_r(q)}{60+\operatorname{rank}_r(d)}
$$

可启用向量与 rerank，也可以在没有模型服务的情况下使用全文、图谱与本地记忆；各条路径按实际可用能力参与。

### 03 · Trust / 可信上下文

把「应该去哪找」与「有权看什么」拆开。

```math
\mathrm{Context}(e,t)=\operatorname{Pack}_B\left(\operatorname{Rank}_q\left(\left(\bigcup_{s\in\mathrm{Sources}(t)}s\right)\cap\mathrm{Readable}(e)\right)\right)
```

这是系统的设计约束：来源范围不能扩大权限，最终装入的内容必须可读。实际检索管线允许先做粗粒度 principal 预过滤，在融合后逐条执行最终 ACL 判定，再进入上下文装填。

| 维度 | 当前基础能力 |
| --- | --- |
| **身份** | Agent ID 与用户身份、团队成员标签、角色、会话及任务范围 |
| **可见性** | private / team / agent / restricted / task |
| **可解释性** | `decideRead` 返回判定及原因；`authorizeWrite` 负责角色写入判定 |
| **上下文组装** | 按项目、文档、章节、画像与 lesson 选择来源；按预算装填及按需下钻 |
| **隔离边界** | 本地兼容模式不等于多租户认证；网络部署必须另外建立可信身份及服务授权 |

### 04 · Flow / 人和 Agent 的协作愿景

```mermaid
flowchart LR
    A["Reusable Context Recipe"] -.-> B["Task · memory plan"]
    B -.-> C["Authenticated Context Pull"]
    C -.-> D["Human / Agent / Workflow"]
    D -.-> E["Report / Next Task"]
    E -.-> B
    classDef road fill:#3c3022,stroke:#e4bd7a,color:#fff4df,stroke-dasharray:5 4
    class A,B,C,D,E road
```

记忆配方与执行者解耦；任务保留配置快照，在执行者获得上下文时重新判定访问权限。未来的调度服务应当消费这套接口，不直接访问记忆数据库。授权缺口由所有者批准，任务状态与执行尝试由规则校验并保留原因。Python scheduler 已有本地原型，包含任务、记忆来源配置、建议、授权请求与 dispatch 生命周期；完整分布式执行与生产级授权仍是**演进方向**。

| 目标 | 设计选择 |
| --- | --- |
| 可复用编排 | 记忆来源、任务、执行者独立配置；任务依赖与产出组成 DAG。 |
| 可解释匹配 | 基于可读相关记忆衡量专长，证据不足时降低置信度；不向无权读者展示记忆正文。 |
| 最小授权 | 缺失权限时请求 owner 批准，为特定任务授权；不因任务分派自动放宽 ACL。 |
| 可靠执行 | 一次尝试对应一个 dispatch，记录状态、原因与租约；失联不等于已停止。 |
| 无人值守护栏 | 只读默认、写入显式开启、隔离凭证、工作目录约束；模型提出建议，规则验证执行。 |

## Quickstart

> 当前工作分支是开发快照。已恢复 mem、agent、proxy、panel 与 Python scheduler，并新增 coding-agents 客户端适配；完整工作区清单、其余包及原始自动化测试仍待补齐。以下命令以本地源码构建为例。

环境：Node **22.5+**、pnpm **9**。

```bash
git clone https://github.com/zyfwudi/so-mind.git
cd so-mind

# 当前快照未跟踪 workspace 清单；仅在本地缺失时补一个。
test -f pnpm-workspace.yaml || printf "packages:\n  - 'packages/*'\n" > pnpm-workspace.yaml
pnpm install

pnpm --filter @so-mind/mem build
pnpm --filter @so-mind/agent build
```

### 无模型也能运行的第一份记忆

以下示例使用临时 SQLite 库及本地全文检索，不需要 API key，也不会访问个人长期记忆库。在仓库根目录运行：

```bash
node --input-type=module <<'JS'
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createManagedAgentMemory } from './packages/agent/dist/index.js';

const dir = await mkdtemp(join(tmpdir(), 'so-mind-demo-'));
const { agent, managed } = await createManagedAgentMemory({
  dbPath: join(dir, 'memory.db'),
  agentId: 'demo-agent',
  userId: 'demo-user',
  embedding: false,
  chat: false,
  gateway: { rerank: { enabled: false } },
});

try {
  await agent.remember({
    content: 'Architecture rule: use SQLite for local persistence.',
    visibility: 'private',
  });
  const hits = await agent.recall('SQLite', { k: 3 });
  console.log(hits.map(({ doc, score }) => ({
    text: doc.pageContent, score,
  })));
} finally {
  await managed.close();
  await rm(dir, { recursive: true, force: true });
}
JS
```

### 当你需要模型能力

三种模型共用一个 `GatewayConfig`，显式选择哪些能力开启：

```ts
// 将 gateway 传入 createManagedAgentMemory({ gateway, ...options })
const gateway = {
  baseUrl: 'https://gateway.example',
  token: process.env.SO_MIND_GATEWAY_TOKEN,
  relayPath: '/rest',
  chat: { enabled: true, proxyPath: '/v1/messages', model: 'your-chat-model' },
  embedding: { enabled: true, proxyPath: '/v1/embeddings', dimensions: 1536 },
  rerank: { enabled: true, proxyPath: '/v1/rerank', timeoutMs: 15_000 },
};
```

各路可独立指定 `model`、`timeoutMs`（embedding 还能配置维度、批量与并发），连接同一兼容 relay。默认路由是通用占位约定，并不意味着可以直接请求任意模型提供商。

```bash
# 环境变量方式（由部署方填入实际的服务配置）
export SO_MIND_PROFILE=gateway
export SO_MIND_RERANKER=gateway
export SO_MIND_GATEWAY_BASE_URL=https://gateway.example
export SO_MIND_GATEWAY_PATH=/rest
export SO_MIND_CHAT_PROXY_PATH=/v1/messages
export SO_MIND_EMBED_PROXY_PATH=/v1/embeddings
export SO_MIND_RERANK_PROXY_PATH=/v1/rerank
```

`SO_MIND_GATEWAY_TOKEN` 由可信部署环境注入；保留旧版 `SO_MIND_EMBED_BASE_URL` 和 `SO_MIND_EMBED_TOKEN` 作为兼容别名。显式代码配置优先于环境变量，环境变量优先于已保存设置及默认值。凭证不进入持久化 chat 配置。

### Local Playground API

```bash
SO_MIND_PROFILE=local node packages/agent/dist/playground-cli.js \
  --store-dir "$(mktemp -d)" --port 8787
# 在另一个终端
curl http://127.0.0.1:8787/api/playground/status
```

仅在 loopback 上进行本地开发。没有 token 的本地 API 不具备认证；绑定其他地址要求独立的访问凭证，不能以此代替生产多租户授权。

### Event-driven collaboration (local prototype)

SoMind coordinates a user's Task Graph and Memory Graph through task-specific
Context Chains. The local scheduler can now run a persistent transactional
Inbox/Outbox loop to queue planning and wake explicitly authorized registered
executors when dependencies and consent are ready. See the
[Scheduler event flow guide](packages/scheduler/README.md). Native agent models
and authentication remain unchanged. Automatic semantic result ingestion and
distributed coordination are future work.

### Scheduler CLI

Python **3.10+**，核心只依赖标准库。可直接检查入口：

```bash
cd packages/scheduler
PYTHONPATH=src python3 -m so_sched.cli --help
```

调度器默认本地模式；模型网关复用前面的 `SO_MIND_GATEWAY_BASE_URL`、`SO_MIND_GATEWAY_TOKEN`、`SO_MIND_GATEWAY_PATH` 与 `SO_MIND_CHAT_PROXY_PATH`。使用 `SO_SCHED_LLM=gateway` 显式启用模型，`SO_SCHED_LLM_MODEL` 可覆盖共享 chat model。不要把调度器服务凭证交给执行器。

### LLM 记忆代理

执行 `pnpm --filter @so-mind/proxy build`（先构建 mem 和 agent）后，可用 `node packages/proxy/dist/cli.js start --port 8788` 启动；将 OpenAI 兼容客户端 base URL 指向 `http://127.0.0.1:8788/v1`，或将 Anthropic 客户端指向 `http://127.0.0.1:8788`。代理默认仅监听本地，转发客户端的上游凭证，支持 OpenAI Chat Completions / Anthropic Messages 的分层记忆注入与 SSE 转发。代理本身没有身份认证，**不要暴露给不可信网络或用户**。新客户端使用 `x-so-mind-session` 和 `x-so-mind-workspace` 标记会话与项目；兼容旧命名，两个版本的标记均不会转发给上游。

**Claude Code / Codex**：使用 [`@so-mind/coding-agents`](packages/coding-agents/README.md) 注册原生 Hooks 和 MCP stdio server。保留客户端原有模型、认证和订阅，请求不经过 SoMind；适配层只调用本地记忆 facade。无需启动 Proxy，也不需要 API Key。


### 管理面板

`pnpm --filter @so-mind/panel dev` 启动本地面板（默认端口 5173），通过 Vite 代理连接记忆 API（8787）与调度器（8790）。面板不直接读写数据库，身份、可见性和任务状态仍由对应服务裁决。仅在可信本地环境使用。

## Status

| 模块 | 状态 | 内容 |
| --- | --- | --- |
| `@so-mind/mem` | 🟢 源码与构建可用 | 存储、索引、全文/向量/图谱、融合、分层、遗忘与 lesson |
| `@so-mind/agent` | 🟢 源码与构建可用 | AgentMemory、ACL、模型蒸馏、知识、上下文装填、Hook 适配、Playground API |
| `@so-mind/proxy` | 🟢 源码与构建可用 | OpenAI Chat Completions、Anthropic Messages HTTP 代理（独立旧接入端）、分层注入、流式转发、会话捕获与维护 |
| [`@so-mind/coding-agents`](packages/coding-agents/README.md) | 🟢 新增本地适配 | Claude Code / Codex 原生 Hooks 和 MCP，本地记忆读写，不接管模型请求 |
| `@so-mind/panel` | 🟢 源码与构建可用 | React 管理面板、记忆与图谱浏览、链编辑、任务与执行者管理 |
| `packages/benchmark` | ⚪ 待补齐 | 系统评测 |
| `packages/scheduler` | 🟡 本地原型 | Python CLI / HTTP API、任务 DAG、授权请求、记忆匹配、dispatch 状态与租约 |

两套 TypeScript 核心包的 ESM/CJS/类型声明构建及类型检查已通过。Python scheduler 已通过 CLI、临时 SQLite、模拟网关、模拟执行器、上下文预算和本地 HTTP 鉴权检查。当前分支尚无完整原始回归套件，未宣称通过生产级多租户、真实网关、完整工作区或端到端调度验证。

## Contributing

- AI coding agent：先读 [AGENTS.md](AGENTS.md)；Claude Code 可从 [CLAUDE.md](CLAUDE.md) 进入。
- 人类贡献者：优先保护可追溯性、授权边界、可降级路径和公开接口。
- 设计原则：模型提案、规则裁决；单点授权；结果可解释；能用规则就不依赖生成式模型。

<div align="center">

**让记忆成为可复用的能力，让上下文成为可信的契约。**

SoMind · Agent Brain

</div>


### 从旧版迁移

品牌统一为 **SoMind**，npm scope 为 `@so-mind/*`，环境变量前缀为 `SO_MIND_`，新存储默认目录为 `.so-mind/`。原有 `SO_MEMORY_*` 环境变量及 `.so-memory/` 存储仍兼容（新变量优先；新目录不存在时继续使用已有旧目录），不会自动移动或删除数据库。旧 CLI 名称仍可用；新命令为 `so-mind-playground`。更新 Git remote 时注意 workspace key 依据 remote URL 计算，已存在的项目关联不会自动重写。
