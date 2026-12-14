# Magpie 与 Magpie Portal 团队使用手册

> 面向研发团队的零门槛操作指南：5 分钟学会用 **Magpie** 统一管理 AI 编程工具，并通过 **Magpie Portal** 插件无缝接入公司内网部署的大模型。

---

## 一、什么是 Magpie？为什么团队要用它？

**[Magpie](https://usemagpie.ai)** 是一个运行在本机的 **AI 编程工具模型调度中枢与本地网关**（支持桌面窗口、菜单栏快捷面板、CLI 与 Web 模式）。

在没有 Magpie 之前，团队成员通常会遇到这些麻烦：
- Claude Code、Codex、OpenCode、Cursor、Zed 等工具各自有一套配置文件和协议格式（Anthropic Messages / OpenAI Chat / OpenAI Responses），换一个模型要挨个改配置；
- 公司内网大模型往往只提供 OpenAI 兼容接口，Claude Code 等工具无法直接对接；
- 多个环境（开发 / 测试 / 预发 / 生产）之间来回切换非常繁琐。

**引入 Magpie 之后：**
- **一处配置，全局通用**：所有模型提供商（包括外部订阅和公司内网模型）统一接入 Magpie，点一下即可切换给 Claude Code / Codex / OpenCode / Cursor 使用；
- **自动协议转换**：Magpie 本地网关（默认 `http://127.0.0.1:3425`）会自动把 Anthropic `/v1/messages`、OpenAI `/v1/chat/completions` 等协议互相转换，让 Claude Code 也能丝滑调用公司内网 OpenAI 兼容模型；
- **用量与状态可视化**：在一个界面里统一查看模型列表、路由状态、调用耗时与 Token 统计。

---

## 二、什么是 Magpie Portal 插件？

**Magpie Portal**（包名 `magpie-portal`）是为 Magpie 开发的**内网大模型接入插件**。

公司内网模型通常部署在隔离的 Kubernetes 集群 Pod 中，通过 Pod 内的 Unix Domain Socket（如 `/var/run/llm.sock`）提供服务，无法直接暴露公网或内网 HTTP 端口。过去大家需要手动在终端常驻运行 `tunnel.mjs` 隧道脚本，断了还要手动重启。

**Magpie Portal 彻底替代了手动隧道脚本：**

```mermaid
flowchart LR
    A["Claude Code / Codex / OpenCode / curl"] --> B["本地 Magpie 网关<br/>http://127.0.0.1:3425"]
    B --> C["Magpie Portal 插件<br/>按 &lt;环境ID&gt;/&lt;模型名&gt; 路由"]
    C --> D["SSH 持久会话池<br/>懒加载 · 空闲回收 · 漂移自愈"]
    D --> E["跳板机 / K8s 控制节点<br/>kubectl exec -i"]
    E --> F["模型 Pod 内 Unix Socket<br/>/var/run/llm.sock"]
```

核心亮点：
- **全程可视化配置**：在浏览器页面里点点鼠标即可完成接入，内置参数查找命令和排错手册；
- **多环境统一管理**：一套配置同时管理多个集群环境，左侧一键启用/停用；
- **一键导入 & 脱敏分享**：老同学导出一份脱敏 JSON（自动剔除私钥路径和敏感 Header），新同学拖进去补填 SSH 地址即可用；
- **高可靠连接池**：首次请求才懒加载建立 SSH 会话，支持流式 SSE 实时输出，Pod 重启漂移自动重新发现自愈，长时间无请求自动释放 SSH 进程。

---

## 三、安装前准备（2 分钟）

1. **安装 Magpie**
   - 前往 [usemagpie.ai](https://usemagpie.ai) 下载安装对应系统（Windows / macOS / Linux）的 Magpie。
   - 打开终端执行确认安装成功：
     ```bash
     magpie --version
     ```
2. **确认本机具备 OpenSSH 客户端**
   ```bash
   ssh -V
   ```
   *(Windows 10/11、macOS、Linux 一般均已内置。)*
3. **确认已连上公司内网 / VPN**，且拥有目标宿主机或跳板机的 SSH 登录权限。

---

## 四、5 步上手：安装并配置 Magpie Portal

### 第 1 步：安装 Magpie Portal 插件

在终端执行以下命令（零构建，直接从 GitHub 安装）：

```bash
magpie plugin add github:HoikanChan/magpie-portal
```

安装后检查加载状态：

```bash
magpie plugin list
```

看到 `magpie-portal` 状态为 `on` 即表示插件已加载成功。

---

### 第 2 步：打开可视化配置控制台

任选一种方式唤起配置页：
- **方式 A（桌面端推荐）**：打开 Magpie 窗口 → 进入 **Providers** → 找到 **Magpie Portal (内网模型)** → 点击 **连接 / 登录（Sign in）** → 选择「**可视化配置内网模型环境 (Magpie Portal)**」。
- **方式 B（命令行）**：在终端执行：
  ```bash
  magpie plugin login magpie-portal
  ```
  *(如果是远程服务器/无桌面环境，可加 `--no-open` 参数仅打印链接。)*

浏览器会自动打开本地可视化配置控制台。首次打开（尚无环境时）会展示 **4 步欢迎引导页**：

![首次打开 Magpie Portal 的欢迎引导页](https://cdn.jsdelivr.net/gh/HoikanChan/pics@main/img/01-welcome.png)

---

### 第 3 步：新建环境，或一键导入团队分享的配置

#### 方案 A：一键导入同事分享的配置（最快，推荐新同学）

如果团队已有同事配好环境，让对方在页面里点「导出」发你一份脱敏 `.json`（或者你手里有以前用过的旧版 `remote-config.json`）：

1. 点击左侧 **「📥 导入配置」**；
2. 将 `.json` 文件拖入虚线框，或直接把 JSON 文本粘贴进文本框；
3. 系统会自动识别格式（标准 `portal.json` 或旧版 `remote-config.json`），实时预览解析出的环境列表，并标出缺失的待补填字段（如 `ssh.host`、`models`）；同名环境可选择「覆盖」或「保留两者（自动加 `-2` 后缀）」。

![一键导入配置弹窗与旧版 remote-config.json 自动转换预览](https://cdn.jsdelivr.net/gh/HoikanChan/pics@main/img/02-import-modal.png)

#### 方案 B：手动新建环境

点击左侧 **「+ 新增环境」**，按右侧表单依次填写核心参数：

![多环境可视化配置界面](https://cdn.jsdelivr.net/gh/HoikanChan/pics@main/img/03-env-editor.png)

| 配置项 | 示例值 | 说明 |
|---|---|---|
| **环境 ID** | `nce-dev` | 自定义集群名称（仅限字母/数字/`-`/`_`/`.`），将作为 Magpie 中的模型前缀 |
| **SSH 主机地址** | `root@10.176.225.12` | 能执行 `kubectl` 的跳板机或宿主机地址（非 22 端口可改右侧 SSH 端口） |
| **K8s 命名空间** | `llm` | 大模型 sidecar Pod 所在的 Kubernetes Namespace |
| **Pod 标签选择器** | `app=sidecar` | 用于自动查找 Running 状态的 Pod，Pod 重启漂移后会自动重新发现 |
| **Unix Socket 路径** | `/var/run/llm.sock` | Pod 容器内模型服务监听的 `.sock` 路径 |
| **OpenAI API 前缀** | `/v1` | 通常为 `/v1`（最终访问 `/v1/chat/completions`） |
| **模型列表** | `qwen3.6-27b` | 服务端真实模型名；支持回车/逗号批量添加，也可点右上角「自动探测模型」 |

> **不知道 K8s 参数怎么填？** 点击表单下方的「❓ 不知道 Namespace、Pod Selector 或 Socket 路径怎么填？」折叠区，或点击顶部 **「📖 完整配置指引」**，里面提供了可直接复制的 `kubectl` 查找命令。
>
> 如果需要配置**双跳跳板机 (`ssh.jump`)**、**指定私钥路径 (`ssh.identityFile`)**、**多容器 Pod 容器名 (`k8s.container`)**、**自定义 `kubeconfig`** 或**自定义 HTTP 请求头 (`headers`)**，展开底部的「⚙️ 4. 高级选项」即可填写。

---

### 第 4 步：完成 SSH 免密登录（首次配置必做）

因为插件在后台以非交互模式（`BatchMode=yes`）自动维护 SSH 连接池，无法弹窗输入密码，因此首次连接某台机器前需要配置一次 SSH 免密公钥。

点击顶部 **「🔑 SSH 免密助手」**（或在第 5 步测试连接失败时自动弹出），页面会自动为你检查并生成本机 `~/.ssh/id_ed25519.pub` 公钥，同时给出**本机一步安装命令**和**远端粘贴命令**：

![首次 SSH 免密登录引导卡片](https://cdn.jsdelivr.net/gh/HoikanChan/pics@main/img/04-ssh-guide.png)

操作步骤：
1. 点击「方式 A」右侧的 **复制** 按钮，粘贴到你本机的终端执行（仅这一次会提示输入远端登录密码）；
2. 执行完成后，回到页面点击 **「🔄 我已执行，重新检测免密」**，看到绿色通过提示即可。

---

### 第 5 步：三步连通性自检并保存生效

填完参数并配好免密后，点击左下角 **「🧪 测试连接」**，页面会实时流式执行三步检测：
1. **SSH 连通与免密校验** — 验证网络与公钥免密是否可用；
2. **K8s Pod 实例发现** — 验证远端 `kubectl` 能成功查到 Running 状态的 Pod 并显示 Pod 名称；
3. **模型对话自检** — 向第一个模型发一条真实测试消息 `hi`，验证 Unix Socket 链路和回复正常。

三步全部变绿、左侧环境状态灯亮起绿灯后，点击右下角 **「✅ 保存并完成」**：

![三步连通性测试全部通过画面](https://cdn.jsdelivr.net/gh/HoikanChan/pics@main/img/05-connectivity-test.png)

> **重要提示**：点击「保存并完成」后，配置会自动写入 `~/.config/magpie/portal.json`，临时配置页随之关闭。如果你在配置之前 Magpie 桌面端就已经在运行，回到 Magpie 的 **Providers → Magpie Portal** 点一下 **刷新模型（Refresh）**（或重启一次 Magpie），新模型就会立刻出现在模型列表中。

---

## 五、怎么调用已接入的内网模型？

### 1. 先看清模型命名规则

运行 `magpie models` 可以查看当前所有可用模型，命名规则非常直观：

- **多环境统一格式**：`magpie-portal/<环境ID>/<模型名>`
  - 例如：`magpie-portal/nce-dev/qwen3.6-27b`
- **单环境简写**（当左侧**仅启用了 1 个环境**时，额外提供不带环境前缀的简写）：
  - 例如：`magpie-portal/qwen3.6-27b`

在配置页顶部蓝色提示条中也会实时预览你当前的模型调用名。

### 2. 一键测通（推荐首次配置后执行）

```bash
# 查看已注册的模型列表
magpie models

# 通过 Magpie 网关做一次端到端自检
magpie provider test magpie-portal
```

### 3. 在常用 AI 编程工具里使用

- **Magpie 桌面端（最简单）**：打开 Magpie 主窗口或菜单栏面板，在 **Agents** 页面直接为 Claude Code / Codex / OpenCode / Cursor 下拉选择 `magpie-portal/nce-dev/qwen3.6-27b` 即可。
- **Magpie 命令行一键切换**：
  ```bash
  # 切换 Claude Code 使用内网模型
  magpie claude magpie-portal/nce-dev/qwen3.6-27b

  # 切换 Codex 使用内网模型
  magpie codex magpie-portal/nce-dev/qwen3.6-27b

  # 切换 OpenCode 使用内网模型
  magpie opencode magpie-portal/nce-dev/qwen3.6-27b
  ```
  切完直接正常启动 `claude` / `codex` / `opencode` 对话即可。

### 4. 用脚本或 `curl` 直接请求 Magpie 本地网关

任何兼容 OpenAI API 或 Anthropic API 的脚本、IDE 插件都可以直接指向 Magpie 本地网关（默认 `http://127.0.0.1:3425`）：

```bash
# 1. 查看网关已挂载的模型列表
curl http://127.0.0.1:3425/v1/models

# 2. 发送对话请求（支持 stream: true 流式输出与 stream: false）
curl http://127.0.0.1:3425/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer magpie" \
  -d '{
    "model": "magpie-portal/nce-dev/qwen3.6-27b",
    "stream": true,
    "messages": [{"role": "user", "content": "用三句话介绍一下自己"}]
  }'
```

---

## 六、团队协作与日常管理技巧

### 1. 一键安全脱敏导出，分享给新同事

配置好集群后，点击底部 **「📤 导出」**（导出当前环境）或左侧 **「📤 导出全部」**。

弹窗默认勾选 **「启用安全脱敏」**，会自动清空你本机的 `ssh.identityFile` 路径，并剔除所有包含 `authorization` / `token` / `key`（不区分大小写）的敏感 Header，确认无误后一键复制 JSON 或下载 `.json` 文件发到群里即可：

![安全脱敏导出配置弹窗](https://cdn.jsdelivr.net/gh/HoikanChan/pics@main/img/06-export-sanitize.png)

### 2. 多环境灵活切换与热加载

- 左侧环境卡片的蓝色开关可随时启用/停用某个环境；
- 直接修改 `~/.config/magpie/portal.json` 中的连接参数或 Header，**下次请求会自动热加载并重建该环境的连接池**，无需重启 Magpie（仅新增/删除模型名时需点一次刷新或执行 `magpie sync`）。

### 3. 随时翻阅内置配置与排错手册

点击配置页右上角 **「📖 完整配置指引」**，随时查看 4 步上手指南、`kubectl` 参数查找命令、Magpie 安装片段和常见报错排查表：

![内置完整配置指引与参数查找命令弹窗](https://cdn.jsdelivr.net/gh/HoikanChan/pics@main/img/07-guide-modal.png)

---

## 七、常见问题排查（FAQ）

| 报错 / 现象 | 原因 | 解决方法 |
|---|---|---|
| `curl` 返回 `Magpie Portal (内网模型) has no endpoint configured` (HTTP 502) | 插件刚装完时 `portal.json` 还是空的，Magpie 网关进程缓存了空模型列表 | 在 Magpie 桌面端 **Providers → Magpie Portal** 点一下 **刷新模型**，或重启一次 Magpie（命令行用户先 `magpie sync` 再重启 `magpie serve`），确认 `curl http://127.0.0.1:3425/v1/models` 出现模型后再调用 |
| 测试连接第 1 步报「SSH 免密认证未通过」 | 远端未安装本机公钥，或目录权限不合规 | 使用页面内「SSH 免密助手」安装公钥；同时确认远端 `chmod 700 ~/.ssh`、`chmod 600 ~/.ssh/authorized_keys` 且 sshd 开启 `PubkeyAuthentication yes` |
| 测试连接第 2 步报「未找到运行中的 K8s Pod」 | Namespace / Pod Selector 填写有误，或远端使用非默认 kubeconfig | 登录跳板机执行 `kubectl get pods -A --show-labels` 核对参数；若集群有独立 kubeconfig，在「高级选项」填写 `k8s.kubeconfig` |
| 测试连接第 3 步报 `curl 退出码 7` | Pod 内不存在该 `socketPath` 或模型 sidecar 尚未就绪 | 执行 `kubectl exec -n <ns> <pod> -- ls -la /var/run` 核对 socket 路径；多容器 Pod 需在高级选项填写 `k8s.container` |
| 对话中途目标 Pod 被驱逐或重建 | K8s 弹性扩缩容或发布导致旧 Pod 销毁 | 无需人工干预——插件内置 **Pod 漂移自愈**，单会话连续重建失败 2 次会自动重跑 `kubectl get pods` 切换到新 Pod |
| 以后想修改配置，怎么再次打开配置页？ | 临时配置页在「保存并完成」后会自动关闭释放端口 | 在 Magpie 中再次点击 **Magpie Portal → 连接 / 重新配置**，或执行 `magpie plugin login magpie-portal` 即可重新打开 |
| 想脱离 Magpie 单独调试或预览配置页？ | — | 在插件目录运行 `npm run ui`，访问终端打印的 `http://127.0.0.1:<端口>` 即可 |
