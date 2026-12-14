<img src="assets/icon.svg" width="64" height="64" alt="Magpie Portal">

# magpie-portal

符合 **Magpie / OpenCode Provider Plugin** 规范的内网大模型接入插件（纯 Node.js 20+ ESM，零构建、零第三方运行依赖）。

> 📖 **团队成员上手请直接阅读图文版用户手册：[Magpie 与 Magpie Portal 团队使用手册](docs/USER_GUIDE.md)**（含「什么是 Magpie」、5 步配置实操截图、工具调用方式与 FAQ）。

## 核心特性

- **全程可视化配置页**：通过 Magpie 连接入口（OAuth 流程）自动拉起本地配置页，内置完整新手引导、参数查找命令手册与故障排查表。
- **多环境统一管理**：支持同时接入多个内网集群/环境，自动按 `<envId>/<model>` 暴露模型（单启用环境时同时兼容 `<model>` 简写）。
- **一键导入 / 脱敏导出**：支持拖拽或粘贴标准 `portal.json / bridge.json`，并自动兼容旧版 `remote-config.json`；导出时默认脱敏 `ssh.identityFile` 及含 `authorization / token / key` 的敏感 Header。
- **SSH 免密引导 & 三步连通性自检**：非交互式校验（`BatchMode=yes`），未通时引导一键生成并安装公钥；点击「测试连接」实时反馈 `SSH 免密 → K8s Pod 发现 → 模型对话自检`。
- **高可靠连接池**：懒加载、并发防重入、流式 SSE 零缓冲延迟、Pod 漂移自动重发现自愈、客户端中断即时清理会话、空闲回收与退出防孤儿进程。
- **可插拔传输架构**：V1.0 实现 `k8s-unix-socket`，通过 `transports/registry.mjs` 解耦，便于扩展 `ssh-direct`、`k8s-tcp`、`http-direct` 等传输方式。

---

## 目录结构

```text
magpie-portal/
├── package.json
├── index.mjs                      # Magpie 插件入口（OAuth 唤起配置页、模型注册、custom fetch 路由）
├── config.mjs                     # 配置读写、Schema 校验、热加载、旧版 remote-config.json 兼容、脱敏导出
├── pool-manager.mjs               # 多环境 Transport 实例管理（懒加载、并发防重入、空闲回收、退出清理）
├── transports/
│   ├── registry.mjs               # Transport 工厂注册表（registerTransport / createTransport）
│   ├── base.mjs                   # 公共 SSH 工具（参数拼接、probeKeyAuth、ensureSshKey、读取公钥）
│   └── k8s-unix-socket.mjs        # V1.0 实现：Session / SessionPool / discoverPod / Pod 漂移自愈
└── ui/
    └── config-server.mjs          # 本地临时配置页服务（内嵌单文件 HTML/CSS/JS + 管理 API）
```

---

## 在 Magpie / OpenCode 中安装与使用

### 1. 注册插件

**在 Magpie 中安装（推荐）：**

```bash
# 从 GitHub 直接安装
magpie plugin add github:HoikanChan/magpie-portal

# 或从本地目录直接安装（零构建）
magpie plugin add /绝对路径/magpie-portal

# 查看加载状态
magpie plugin list --json

# 唤起可视化配置页（浏览器自动打开；加 --no-open 仅打印链接）
magpie plugin login magpie-portal
```

**在 OpenCode 中安装：**
在 OpenCode 配置文件（如 `~/.config/opencode/opencode.json`）中添加：

```json
{
  "plugin": ["file:///绝对路径/magpie-portal/opencode.mjs"]
}
```

### 2. 唤起可视化配置页

1. 在 Magpie App 的 **Providers → Magpie Portal** 点击连接，或在终端运行 `magpie plugin login magpie-portal`。
2. 插件会在 `127.0.0.1` 随机端口启动本地配置页并由 Magpie 打开浏览器。
3. 按界面指引新增或导入环境，完成 SSH 免密配置与三步「测试连接」。
4. 点击 **「保存并完成」**，配置自动写入 Magpie 数据目录下的 `portal.json`（默认 `~/.config/magpie/portal.json`，可通过 `MAGPIE_PORTAL_CONFIG` 覆盖），临时页面即时关闭，Magpie 通过 `provider.models()` 自动刷新模型列表。

### 3. 脱离 Magpie 独立调试 & 端到端测试

```bash
# 独立启动可视化配置页
npm run ui
# 可选指定端口：
node ui/config-server.mjs --port 18999

# 运行单元与模块级 E2E 测试
npm test

# 运行真实本机 Magpie 沙盒端到端验证（零污染隔离环境）
npm run test:magpie
```

---

## 配置文件示例（`~/.config/magpie/portal.json`）

```json
{
  "idleTimeoutMs": 600000,
  "defaultEnv": "nce-dev",
  "environments": {
    "nce-dev": {
      "enabled": true,
      "type": "k8s-unix-socket",
      "ssh": {
        "host": "root@10.176.225.12",
        "port": 22,
        "identityFile": "",
        "jump": ""
      },
      "k8s": {
        "namespace": "llm",
        "podSelector": "app=sidecar",
        "container": "",
        "kubeconfig": ""
      },
      "socketPath": "/var/run/llm.sock",
      "apiPath": "/v1",
      "poolSize": 2,
      "requestTimeoutMs": 600000,
      "headers": {},
      "models": ["qwen3.6-27b"]
    }
  }
}
```

---

## 如何扩展新的 Transport 类型

1. 在 `transports/` 目录下新建文件（例如 `transports/http-direct.mjs`），实现统一 Transport 接口：
   - `init(): Promise<void>`
   - `send(req: { method, path, headers, body, signal }): Promise<Response>`
   - `dispose(): Promise<void>`
2. 调用 `registerTransport` 注册工厂与元信息：

```javascript
import { registerTransport } from "./registry.mjs";

class HttpDirectTransport {
  constructor(envId, envConfig) {
    this.envId = envId;
    this.envConfig = envConfig;
  }
  async init() {}
  async send({ method, path, headers, body, signal }) {
    const base = this.envConfig.baseUrl.replace(/\/+$/, "");
    return fetch(`${base}${path}`, {
      method,
      headers: { ...(this.envConfig.headers || {}), ...(headers || {}) },
      body,
      signal,
    });
  }
  async dispose() {}
}

registerTransport("http-direct", (envId, envConfig) => new HttpDirectTransport(envId, envConfig), {
  label: "HTTP Direct (内网直连)",
  description: "直接通过内网 HTTP/HTTPS 访问 OpenAI 兼容服务。",
});
```

3. 在 `pool-manager.mjs`（或入口文件）中 `import "./transports/http-direct.mjs"`，新类型会自动出现在可视化配置页的传输方式下拉框中并被 `PoolManager` 统一调度。
