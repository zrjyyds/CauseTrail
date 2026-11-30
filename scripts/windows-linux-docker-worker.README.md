# Windows → Linux Docker TEST_ONLY 桥

这是普通源码准备入口，不是正式 Controller、Start、S1 capability 或部署授权。原有 formal/strict 拒绝保持。当前测试包括内存通道和真实本地 Node STDIO 子进程，Docker CLI 均使用注入的假 runner；没有 WSL、容器、角色或模型调用。

`createWindowsLinuxDockerTestExecutor({ deployment, files, imageId, commands, launch? })` 实现现有 `CommandExecutor`。部署信息绑定 distribution、Linux Node 路径与 SHA256、单文件 worker bundle 路径与 SHA256；输入必须是精确相对文件白名单与预期 SHA256。只传白名单 UTF-8 内容，不传 Windows 工作区路径，不挂载 `/mnt/d`。容器执行代码仍经过现有 `DockerSandboxExecutor` 与 `linux-docker-candidate`。

握手顺序为 INPUT → Docker create/inspect → READY → 父进程 `beforeDispatch` → GO → Docker start → remove/readback → 私有 workspace 删除/readback → RESULT/worker exit。READY 的 `createdReadbackDigest` 绑定 endpoint、create argv 和实际 inspect，RESULT 的 `configurationDigest` 绑定现有 Linux profile 配置；两者分别计量，通过 `readyDigest` 与 `resultDigest` 关联。父拒绝、STOP、STDIO 错误或 SIGTERM/INT 通过 AbortSignal/Promise 失败进入 finally；不能用 `process.exit` 跳过清理。

父侧解析错误或输出超限先发送 STOP，等待清理与 worker 退出。通道丢失、结果错配或限时后强制结束 WSL client 均返回 `BRIDGE_CLEANUP_NOT_CONFIRMED`；结束 Windows wsl.exe 不证明 Linux worker/container 已收回。容器清理失败时保留私有输入现场，回执标为 PRESERVED。实际本地 Node 子进程测试复用同一 worker STDIO handler，以假 Docker runner 覆盖 stdin EOF、stdout EPIPE、GO 超时与 GO 后 STOP；它不证明 WSL 信号或真实容器清理。

包装 CLI runner 用于在 start 前等待 GO，因此现有模块的 `sandbox.proof` 仍是 `OFFLINE_DOCKER_PROTOCOL`；即使后续受控 WSL 真实执行，也不能将此标签当作真实隔离证明。桥单独记录 `physicalTransport=WSL_REAL_TEST_ONLY` 或 `INJECTED_TEST_ONLY`，两者均为 `formalAcceptance=NOT_VERIFIED`、`liveEnabled=false`。该字段仅描述通道，不授予 S1。Windows Independent Validator 尚未接线，当前不能据此放行最终 Checkpoint。

构建命令：`node scripts/build-windows-linux-docker-worker.mjs <source 内尚不存在的输出目录>`。它仅生成 worker.mjs 与 WORKER_BUILD.json，不部署、不提取 Node、不调用 WSL。Linux 侧还需要另行审定、固定摘要的 Linux Node（Windows node.exe 无法使用），以及单独批准的私有 bundle 部署。将来使用默认 launcher 前必须另获真实 WSL/Docker 调用授权；本轮没有该授权。launcher 固定 System32/wsl.exe，以 env -i 和固定 PATH 启动自校验 Node/bundle，Provider 凭据不进入 worker 或 Docker CLI 环境。

部署可明确指定 `dockerAccess='USER_SOCKET'`（默认）或 `SUDO_DOCKER_TEST_ONLY`，该字段计入 deploymentDigest。后者仅调用固定 `/usr/bin/sudo -n -- /usr/bin/docker <argv>`，没有 shell、密码提示或密码传递，不修改用户组、socket、ACL 或 sudo 配置。真实 sudo 调用及必要的本地受控认证/缓存准备必须另获批准；缓存是否适用于非交互会话、是否能维持到清理阶段仍需实际验证，失败不会自动重试或降级。普通桥构造、bundle 构建和现有离线测试均不会执行 sudo。

独立获准后，可在同一固定 Node/bundle 自校验 argv 后追加 `--readonly-preflight`，并使用与默认 launcher 相同的 `env -i`、HOME 和三个 STDIO 管道启动。此模式不读取 Executor 请求，只依次执行固定 context/version/info/image inspect；首错即停止，不创建工作区或容器。已知安全的 sudo 首行可原样保存；其他 stdout/stderr 仅记录已保留文本的 SHA256、观察字节数及截断状态，不将文本摘要冒充原始字节记录。该标志不在 Executor 请求或 deployment 的可选字段中，普通 bridge 仍走原握手。预检成功只表示当次无提示只读访问可用，不证明交互终端的认证缓存可跨进程复用、后续写操作或清理已获授权，也不绑定宿主动态库字节或矩阵 daemon 同一性。

## 分步授权后入口（当前未执行）

当前 SID1001 可进入其已有 Ubuntu（UID1000），不需要跨 Windows 身份。Linux 没有 Node，socket 对该 UID 不可写。这不授权 sudo、提取 runtime 或部署 worker。`WORKER_BUILD.json` 记录 bundle SHA256、esbuild/Node 版本、全部构建输入与 package lock 摘要，部署时须逐项复核。

`extract-windows-linux-docker-node.py` 仅使用 Python 标准库，默认拒绝执行。单独获准提取后，在 Ubuntu 以当前非 root UID 调用 `python3 <经摘要复核的脚本> --execute-authorized-test-only --docker-access SUDO_DOCKER_TEST_ONLY`。固定官方 Node 镜像必须已存在；它不 pull、不 start、不运行镜像进程、不安装系统包。入口严格检查本地 Unix endpoint 和镜像身份，创建无挂载、只读且从未启动的临时容器，`docker cp` 导出 `/usr/local/bin/node` 到新建 mode0700 临时目录，核对普通文件、nlink、ELF64/架构、SHA256，再通过固定 `--version` 检查宿主动态库兼容性。最终删除且读回导出容器缺席，保留私有二进制和 `NODE_EXTRACTION.json`；失败不会换镜像、改 socket 或安装依赖。这个二进制在可信控制侧运行，并非 Executor 可写的工作区资产。

Node 提取结果不代表 worker 已部署。后续需分别批准将已审核 bundle 按普通字节复制到新私有 Linux 目录、复核 worker/node 摘要与权限、生成精确 deployment JSON；不得覆盖已有受保护安装。仅在 S1 matrix 的原始证据已独立审阅且 bridge 步骤另获授权后，Windows 才可运行 `node --import tsx scripts/run-windows-linux-docker-smoke.ts --execute-authorized-test-only <deployment.json> <尚不存在的独立输出目录>`。它只发送合成 hello.mjs，固定 `/usr/local/bin/node` 和固定镜像 ID，保存 `BRIDGE_SMOKE.json`。这是另一次真实 WSL/Docker 调用，没有正式 Validator/Controller/LIVE 权限，也不会根据外部 matrix 回执解除 strict 门禁。

WSL startup 的任何 stderr（包括 networkingMode 警告）仍会拒绝。launcher 仅保留首个安全错误类别、该块字节数与 SHA256，smoke 保留错误类别链，不复制原始 stderr。若该警告阻断真实 bridge，应保留证据并单独解决环境授权；不修改 WSL 配置，不吞警告后放行。WSL client 被强制结束仍不证明 Linux 进程或容器已清理。
