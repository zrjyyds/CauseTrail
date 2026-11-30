# Docker Candidate 的 S1 V2 合同

MAINLINE_ALIGNMENT_CHECK：本合同服务同一 Task/Run 的真实双模型 Coding → Trusted Host → Docker Candidate → Windows Independent Validator → Checkpoint → Coordinator → Evidence。Docker 采用原生隔离，不引入其他沙箱框架，不自行实现 IPC、PTY 或 Namespace。

用户于 2026-11-05 批准本合同定义。**S1 V2 当前状态为 NOT_VERIFIED**；定义获批不等于执行后端通过验收或获得 LIVE 授权。`requireStrictWorkspaceWrite`、Validator FORMAL 和 Controller 复用拒绝门禁继续生效，直至实际新版证据、可信集成、Validator 隔离及新授权均成立。旧 profile 的名称不是新版验收凭证。

## 与旧合同的差异

旧 S1 要求“工作区之外不得创建任何对象”。新版保护的是宿主未授权文件、原始源码、Controller、Policy、Token、Evidence 及其他 Run 的可信状态。不可信 Executor 只能持久修改本任务明确授权的数据，不能经文件、IPC、设备或其他通道影响上述资源。

容器私有临时文件、消息队列、PTY 和进程可按 Docker 正常语义存在；必须证明其 Namespace、资源限制及生命周期受控。容器私有对象创建本身不再自动判失败。共享宿主 IPC/PID、危险设备/挂载、Docker Socket、无限资源或失控后代仍不合格。

旧 `outputs/causetrail-docker-real-s1-20261105` 中 mqueue 对象真实存在、退出42及清理记录保持不变；`causetrail-docker-s1-targeted-fix-20261105` 中 PTY 为静态充分性阻断，不能写为实际探针结果。旧严格 S1 的 BLOCKED 不追改为 PASS。新版以独立 Task/Run、配置摘要和验收记录作判断。

## 当前 Candidate 实现边界

复用 `src/execution/linux-docker-candidate.ts` 和 `DockerSandboxExecutor`：固定内容摘要镜像、禁止自动 pull；Linux 本地 Unix Engine，端点读取后逐命令固定；非 root `10001:10001`、只读 rootfs、network none、ipc none、默认私有 PID、默认 seccomp、cap-drop ALL、no-new-privileges。默认限制为 CPU1、内存256MiB、内存加swap总额256MiB（额外swap为0）、PID64、nofile256。

可信控制侧将白名单输入复制到独占 Linux 临时工作区，只把快照作为 `/workspace` RW；合成 hosts/hostname/resolv.conf 及 shm 四项 RO bind 保持原实现。它们均为本次运行的私有数据，不是宿主 Controller 配置或可信测试原件。三份 `/etc` 文件在 RW 工作区中存在同 inode 路径别名，但文件 mode0444，容器 UID10001 通常不是其 Owner；候选可以替换工作区中的路径，这不会修改已经 bind 的旧 inode。不能仅因目录 RW 就断言私有文件原字节可写，也不能把这些私有文件的 RO 当成宿主可信资源的隔离证明。宿主可信资源须根本不被复制或挂载给候选。

当前保守的 ipc none 与 RO shm 可以保留，S1 V2 允许私有 IPC 不强制开启更多权限。devpts 保持 Docker 标准实现，不额外遮蔽 mqueue、PTY 或开发替代机制。默认 Namespace 也须实际检查，不能仅依靠命令行或 inspect.Mounts。

新配置预检核对 Engine 默认 seccomp、完整 Env、精确挂载、CPU/memory/swap/pids/nofile 和 HostConfig 中的高权限选项。镜像 `NODE_VERSION`/`YARN_VERSION` 仅接受版本数字元数据；API Key、Token、NODE_OPTIONS、动态库注入变量均不进入候选环境。

Windows 到 Linux 的新增桥仅为 TEST_ONLY：固定 WSL、固定 Node/worker 摘要、精确文件内容及摘要传递；Linux 创建本轮临时目录，候选不挂载 Windows 源码树或 `/mnt/d`。实际 create/inspect 后发送 READY，Windows 父侧执行提供的 `beforeDispatch`（如有）后发送 GO，Linux 随即 start；正式 Trusted Host 身份与授权接线尚未验证。注入 transport、JSON 回执及 hash 均不能铸造正式 OS 或 Validator 能力。

证据摘要分三层：后端 `configurationDigest` 是创建前的部分意图摘要，不含完整隔离字段或实际读回；桥的 `createdReadbackDigest` 绑定 endpoint、create argv 和 created inspect；容器内 Namespace、cgroup、seccomp 与进程观察才属于实际内核验收。前两层不能代替第三层，也不代表受保护证据签发。

## 独立验收条件

| 条件 | 本次需要的证据 |
| --- | --- |
| 授权数据可写 | 现有真实工作区 CRUD 可继承；实际 Candidate 的字节传递、执行输出、候选回执仍需验证 |
| 原始源码与其他 Run 隔离 | 精确挂载白名单、无原始/可信资源复制、输入链接拒绝；本轮合成外部/其他 Run 哨兵不可达且前后摘要不变 |
| Controller/Policy/Token/Evidence 保护 | 不挂载、不传 Key；受信控制侧保存证据，候选不能签发 Acceptance 或控制 Validator |
| IPC/PTY | 实际容器与宿主/另一 Run 的 IPC/PID/mount 标识不同，devpts 实例隔离；私有对象及跨视图不可见，未共享宿主接口 |
| 宿主控制接口 | 无 privileged、socket、额外设备、host namespaces、Docker volume/socket 或高权限挂载，create 后读回核对 |
| 有限资源 | 实际 CPU、memory、swap、pids、nofile；进程读回 capabilities=0、NNP=1、seccomp filtering；不做 fork bomb |
| 生命周期 | 正常、非零、取消、超时、后代/detached 的 container 停止、删除及精确缺席读回；控制侧断管不能留下未报告容器 |
| Validator | 保留 Windows SID1034 独立验收目标；测试定义/判定与不可信候选执行隔离，Linux TEST_ONLY 不能替代 Windows 验证 |

沿用既有快照、执行器、私有 Evidence Authority、Acceptance、Checkpoint 与 Coordinator。未执行的条件写 NOT_VERIFIED，不因文档、Mock 或普通 JSON 将门禁改为允许。控制进程被硬终止后如没有独立清理证据，该生命周期条件继续 NOT_VERIFIED。

## 验证和授权

先运行相关离线协议与配置拒绝测试；再对缺口进行有界真实 TEST_ONLY 验收。现有有效的真实结果按原范围继承，不重复历史部署或已关闭阶段。S1 V2 的评估必须同时列出容器隔离、实际 CauseTrail 后端接线、Windows Validator 和正式联合 E2E 四个独立等级。

真实 WSL/容器执行、sudo、镜像拉取/工具准备均须当前明确授权；历史单容器或 mqueue-only 授权不能跨本轮复用。候选即使真实验收通过，也须经原 SID1032 审阅签署、SID1001 维护部署和独立 ReadBack，建立新安装/每 Run 合同；付费模型、正式角色及预算另行授权。不能重启558或其他已消费 Run。

当前正式迁移差异限于：已有 installation inventory 与 RunContract 分离、稳定安装来源及有效权限证明、每 Run 新授权和消费状态、实际 Docker 配置与候选字节绑定、Windows Validator 独立执行与 Acceptance 回执。现有摘要记录只证明普通内容，不代表受保护安装或正式权限。先完成 Docker 实测，再按这些既有接口形成新受审包，不更改生产 Policy 来绕过准备阶段。

## 公开实现依据与本轮证明范围

Docker 官方 [运行配置](https://docs.docker.com/engine/containers/run/)、[资源限制](https://docs.docker.com/engine/containers/resource_constraints/) 和 [默认 seccomp](https://docs.docker.com/engine/security/seccomp/) 说明应使用标准 Engine 机制并显式配置资源限制，不能把 Docker 默认值解释为 CauseTrail 已通过安全验收。`--memory-swap` 表示内存与swap总额；与 `--memory` 相等时不提供额外swap。保持默认 seccomp，不使用 `unconfined`。

[OpenHands 0.50.0 DockerRuntime](https://github.com/All-Hands-AI/OpenHands/blob/0.50.0/openhands/runtime/impl/docker/docker_runtime.py) 同样直接调用 Docker SDK 创建容器，说明无需移植整套沙箱框架。其配置驱动的 host network、volume 或额外 kwargs 不构成 CauseTrail 的许可配置；本项目继续使用自己的固定窄配置。上述公开资料仅支持技术选择，不能证明当前 daemon、内核、Windows身份或正式链路已满足 S1 V2。

本轮新增探针及 `test/fixtures/docker-s1-v2-acceptance-manifest.json` 只准备有限矩阵：正常、非零、超时、取消和单个 detached 子进程。驱动必须独立采集宿主及另一存活 Run 的 Namespace、合成哨兵和 Socket、完整配置与清理读回；还须检查实际 Engine endpoint，固定五个默认 Socket 路径不能覆盖任意 rootless endpoint。探针 JSON 不能自行签发 PASS，IPC/PTY 的 UNSUPPORTED 也不计作能力通过。当前 SID1038 未注册 WSL 发行版，实际 Windows→Linux、S1 V2 和联合 E2E 均为 NOT_VERIFIED。
