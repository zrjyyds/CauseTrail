# CauseTrail — Evidence-Driven AI Coding Harness

<p align="center">
  <strong>确定性优先 · 证据驱动 · 独立可验收的 AI Coding 框架</strong>
</p>

<p align="center">
  <a href="#license"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="MIT"></a>
  <a href="#evolution-from-minicode"><img src="https://img.shields.io/badge/Evolution-MiniCode→CauseTrail-orange.svg"></a>
</p>

**CauseTrail** 是一个面向真实工程场景的 **Evidence-Driven AI Coding Harness**：它不满足于「模型生成了代码」，而是把每一次模型决策都置于**可独立核验的证据链**之下——从任务发起到最终验收，每一步都留下可追踪、可诊断、可回放的证据。

---

## 一、项目背景与核心创新

LLM 辅助编码面临三个长期痛点：① 模型输出无法独立验收；② 失败难以归因；③ 修复不可控。CauseTrail 把 **可信执行** 与 **证据驱动诊断** 统一到一条链上：

- **可信执行链**：Supervisor → Executor → Trusted Host → Docker Independent Validator → Checkpoint → Coordinator，候选代码在独立隔离环境被独立测试验收，候选不能自行宣告 PASS。
- **证据驱动诊断**：失败先做确定性规则分类（无需模型），仅在证据不足时才生成 AI 假设，并对每条假设做引用真实性 + 阶段归属 + 任务身份 + 因果支持的独立核验。
- **受控自主修复**：修复建立新候选身份与新验收证据，原始失败证据不变；越权/重放/预算超限/模型自验收均被拒绝。

---

## 二、整体架构

```mermaid
flowchart LR
  U[统一用户入口] --> S[Supervisor<br/>gpt-6.1-sol]
  S --> E[Executor<br/>deepseek-v4-pro-0813]
  E --> H[Trusted Host<br/>受控文件/工具白名单]
  H --> V[Docker Independent Validator<br/>独立编译 + 行为验收]
  V --> C[Checkpoint]
  C --> CO[Coordinator]
  CO --> D[Shadow Diagnosis<br/>证据驱动根因诊断]
  D --> R[Controlled Repair<br/>受控自主修复]
```

### 双模型协同与联合 E2E

Supervisor 负责受限规划，Executor 负责候选生成；两者经 Task–Run–Attempt 身份与预算账本绑定，模型不能自扩工具/资源/预算/验收权限。**通用多文件 Coding Task 的部署候选已冻结（Controller + 通用 Validator 资产 + shipment label 多文件 Task + 完整合同摘要），执行交接已完成；正式双模型 Docker 联合 E2E 已就绪，待分阶段授权执行**（见 `docs/`）。

### Docker Sandbox 与 Independent Validator

候选在 Docker 隔离容器独立编译 + 独立行为验证。核心不变量：**可信控制面独立决定验收**——候选不能控制测试、不能伪造 stdout/PASS、退出码 0 但行为错误仍被拒绝。

### Task–Run–Attempt 执行溯源

每次执行绑定 taskId/runId/attemptId + 候选摘要 + 测试摘要 + 镜像身份，形成不可变证据链。

---

## 三、确定性优先的证据驱动根因诊断

1. **确定性分类**：从冻结 T0 证据区分外层异常 / 第一条底层错误 / 已验证根因 / 未验证假设，退出码、权限、预算、授权、功能验收等故障族无需模型即可归类。
2. **AI 假设（仅证据不足时）**：候选根因假设明确标注 `HYPOTHESIS`。
3. **独立验证**：每条假设的引用真实性、内容一致性、阶段归属、任务身份、因果支持由控制侧独立核验——**引用存在 ≠ 根因已验证**，根因保持 `NOT_VERIFIED` 直到独立证据闭环。

### Shadow Diagnosis（只读）

默认只读，不修改正式工作区；诊断证据固定时间点，避免「事后聪明」数据泄漏。

### 受控自主修复

修复建立新候选身份 + 新验收证据，原始失败证据不变；越权/重放/预算超限/自验收均拒绝；生产路径 `retryAllowed=false`。

---

## 四、真实故障数据集与多基线评测

- **73 个真实工程故障案例、88 次故障记录、72 道诊断题、216 个评价槽位**。
- 相比完整上下文 LLM 基线：**证据引用正确率 +4.8pp，无支持假设比例 −5.1pp**。
- 历史诊断响应离线协议通过率 **14.4% → 78.4%**。
- **C2 确定性诊断**确认 5 个历史故障机制，无需新增模型调用；**主动证据核验**已实现（`repair-failure-classification.ts` + `supervisor-diagnosis-*` + `src/web/diagnostic-*`）。
- 真实开源项目 **Signal K 切片修复后 6/6 项独立行为测试通过**。

### 实验阶段严格区分

| 标签 | 内容 | 状态 |
| --- | --- | --- |
| E1 | 真实双模型 Coding + Trusted Host + Docker Independent Validator + Checkpoint + Coordinator 联合 E2E（限定范围） | **已完成（普通任务兼容性仍有限制）** |
| E2/E3 | 诊断评价轮次（72 题 / 216 槽） | 已执行（离线协议） |
| C1 | 确定性诊断（P0-C1） | 已执行 |
| C2 development / capture-eval | 混合诊断开发 + 证据采集评价（2026-11-28） | 已执行 |
| **C2 independent** | **C2 独立实验** | **尚未执行（不宣称完成）** |
| 开发回归 / 离线协议回放 | 历史回归 + 离线回放 | 与正式实验严格区分 |

---

## 五、Workbench（证据控制台）

Web 证据控制台提供 Task/Run/Attempt 溯源、故障 Capture/Shadow/Reference、诊断结果与五层评价的可视化浏览（`src/web/` + `web/`，截图见 `docs/`）。

---

## 六、安装与运行

```bash
npm install
npm run check && npm run check:tests
node test/run-tests.mjs

# 统一用户入口（PREPARE / START / QUERY）
node --import tsx src/multi-agent/unified-user-cli.ts prepare --workspace <path> --task "..." --supervisor gpt-6.1-sol --executor deepseek-v4-pro-0813
```

---

## 七、Evolution from MiniCode

CauseTrail 源自 [MiniCode](https://github.com/LiuMengxuan04/MiniCode)（MIT，Founder Liu Mengxuan 等），在 `study/phase-8-real-agent-e2e` 分支演进：

- **MiniCode（Phase 1–7）**：轻量终端编码助手（Planner/Executor、Docker 沙箱抽象、离线 Trace、真实 Planner 接入）。
- **Phase 8（CauseTrail 起点）**：引入 gated 双模型工作流、Trusted Host、受控修复、可信编码工具与独立审计受控多步工作流。
- **P0/P1/P2（证据驱动诊断 + 产品化）**：确定性优先诊断、Shadow Diagnosis、C2 混合诊断、真实故障数据集、五层评价、通用多文件 Coding + 独立 Validator、统一用户入口（2026-11 未提交成果）。

技术演进主线：**从「模型生成代码」到「每次决策可被证据独立验收」**。

---

## 八、许可证与当前限制

- **License**：MIT（Copyright (c) 2026 Liu Mengxuan），保留原始署名。
- **当前限制**：E1 联合 E2E 已在限定范围完成，但普通任务兼容性仍有限制；C2 独立实验尚未执行；动态假设验证、通用项目支持为**部分实现**（不宣称完全）；普通 Coding Task 恢复待后续阶段。

---

*CauseTrail — 让每一次 AI 编码决策都可被证据独立验收。*
