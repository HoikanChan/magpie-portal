// transports/k8s-unix-socket.mjs — SSH session pool + kubectl exec + curl --unix-socket transport

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { buildSshArgs, probeKeyAuth, resolveSshCommand, runSshCommand, shellQuote } from "./base.mjs";
import { registerTransport } from "./registry.mjs";

const HOP_BY_HOP_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "accept-encoding",
]);

const CURL_EXIT_HINTS = {
  3: "URL 格式错误，请检查 apiPath 与请求路径。",
  6: "无法解析主机地址。",
  7: "无法连接到 Pod 内的 Unix Socket，请检查 socketPath 是否正确以及模型 sidecar 是否已启动。",
  22: "服务端返回 HTTP 错误状态码。",
  28: "请求在 Pod 内执行超时（curl --max-time），可尝试增大高级选项中的 requestTimeoutMs。",
  52: "服务端未返回任何数据（Empty reply from server），模型服务可能正在重启或 OOM。",
  56: "接收响应数据时连接被远端重置。",
};

/**
 * Create an AbortError compatible with standard Fetch API.
 */
function createAbortError(message = "请求已被客户端中断") {
  const err = new Error(message);
  err.name = "AbortError";
  err.code = "ABORT_ERR";
  return err;
}

/**
 * Build kubectl base command with optional --kubeconfig flag.
 * @param {{ kubeconfig?: string }} k8sConfig
 */
export function buildKubectlPrefix(k8sConfig = {}) {
  const parts = ["kubectl"];
  if (k8sConfig.kubeconfig && k8sConfig.kubeconfig.trim()) {
    parts.push("--kubeconfig", shellQuote(k8sConfig.kubeconfig.trim()));
  }
  return parts.join(" ");
}

/**
 * Build the remote `kubectl get pods` command to discover a Running pod matching the selector.
 * @param {{ namespace: string, podSelector: string, kubeconfig?: string }} k8sConfig
 */
export function buildDiscoverPodCommand(k8sConfig) {
  const prefix = buildKubectlPrefix(k8sConfig);
  return (
    `${prefix} get pods` +
    ` -n ${shellQuote(k8sConfig.namespace)}` +
    ` -l ${shellQuote(k8sConfig.podSelector)}` +
    ` --field-selector=status.phase=Running` +
    ` -o jsonpath='{.items[0].metadata.name}'`
  );
}

/**
 * Build the remote `kubectl exec -i` shell command.
 * @param {{ namespace: string, container?: string, kubeconfig?: string }} k8sConfig
 * @param {string} podName
 */
export function buildKubectlExecCommand(k8sConfig, podName) {
  const prefix = buildKubectlPrefix(k8sConfig);
  const parts = [
    prefix,
    "exec",
    "-i",
    "-n",
    shellQuote(k8sConfig.namespace),
  ];
  if (k8sConfig.container && k8sConfig.container.trim()) {
    parts.push("-c", shellQuote(k8sConfig.container.trim()));
  }
  parts.push(shellQuote(podName), "--", "sh");
  return parts.join(" ");
}

/**
 * Discover the first Running Pod matching namespace & label selector via non-interactive SSH.
 *
 * @param {Record<string, any>} sshConfig
 * @param {Record<string, any>} k8sConfig
 * @param {{ timeoutMs?: number, spawnFn?: typeof spawn, sshBinary?: string }} [opts]
 * @returns {Promise<{ pod: string, latencyMs: number }>}
 */
export async function discoverPod(sshConfig, k8sConfig, opts = {}) {
  const start = Date.now();
  if (!k8sConfig?.namespace || !k8sConfig?.podSelector) {
    const err = new Error("缺少 K8s namespace 或 podSelector 配置。");
    err.code = "K8S_CONFIG_INVALID";
    throw err;
  }

  const remoteCmd = buildDiscoverPodCommand(k8sConfig);
  const res = await runSshCommand(sshConfig, [remoteCmd], {
    timeoutMs: opts.timeoutMs ?? 20_000,
    connectTimeout: 10,
    spawnFn: opts.spawnFn,
    sshBinary: opts.sshBinary,
  });

  const latencyMs = Date.now() - start;
  const pod = res.stdout.trim().replace(/^['"]|['"]$/g, "");

  if (res.code !== 0 || !pod) {
    const detail = res.stderr.trim();
    let hint = `请确认远端主机具备 kubectl 权限，且命名空间 "${k8sConfig.namespace}" 下存在匹配 "${k8sConfig.podSelector}" 的 Running 状态 Pod。`;
    if (detail.includes("command not found") || detail.includes("not found")) {
      hint = "远端主机未找到 kubectl 命令，请检查远端 PATH 或是否连接到了正确的跳板机/控制节点。";
    } else if (detail.includes("Forbidden") || detail.includes("Unauthorized")) {
      hint = "远端 kubectl 权限不足，请检查高级选项中的 kubeconfig 路径。";
    }
    const err = new Error(
      `未找到运行中的 K8s Pod（namespace=${k8sConfig.namespace}, selector=${k8sConfig.podSelector}）` +
        (detail ? `：${detail.split(/\r?\n/)[0]}` : "")
    );
    err.code = "K8S_POD_NOT_FOUND";
    err.hint = hint;
    err.stderr = detail;
    throw err;
  }

  return { pod, latencyMs };
}

/**
 * Normalize request path against envConfig.apiPath so we never duplicate prefixes like /v1/v1/...
 * @param {string} apiPath
 * @param {string} reqPath
 */
export function buildFullRequestPath(apiPath = "/v1", reqPath = "/chat/completions") {
  const normApi = (apiPath || "").trim().replace(/\/+$/, "");
  let normReq = (reqPath || "/").trim();
  if (!normReq.startsWith("/")) normReq = "/" + normReq;
  if (!normApi) return normReq;
  if (normReq === normApi || normReq.startsWith(normApi + "/") || normReq.startsWith(normApi + "?")) {
    return normReq;
  }
  return `${normApi}${normReq}`;
}

/**
 * Build the remote shell command that runs curl over unix socket and emits a completion sentinel.
 * Supports GET/POST/PUT/DELETE/PATCH, custom headers, and binary-safe heredoc payload.
 */
export function buildCurlShellCommand({
  method = "POST",
  socketPath,
  fullPath,
  headers = {},
  body = null,
  timeoutSec = 600,
  heredocTag,
  doneTag,
}) {
  const upperMethod = String(method || "GET").toUpperCase();
  const hasBody =
    body !== null &&
    body !== undefined &&
    upperMethod !== "GET" &&
    upperMethod !== "HEAD" &&
    String(body).length > 0;

  const headerFlags = [];
  let hasContentType = false;

  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = String(rawKey).trim();
    if (!key) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (lower === "content-type") hasContentType = true;
    headerFlags.push(`-H ${shellQuote(`${key}: ${rawVal}`)}`);
  }

  if (hasBody && !hasContentType) {
    headerFlags.push(`-H ${shellQuote("Content-Type: application/json")}`);
  }
  if (hasBody) {
    headerFlags.push(`-H ${shellQuote("Expect:")}`);
  }

  const url = `http://localhost${fullPath}`;
  const baseCmd =
    `curl -si --no-buffer --max-time ${Math.max(1, Math.ceil(timeoutSec))} ` +
    `-X ${shellQuote(upperMethod)} ` +
    `--unix-socket ${shellQuote(socketPath)} ` +
    `${shellQuote(url)}` +
    (headerFlags.length > 0 ? ` ${headerFlags.join(" ")}` : "");

  const sentinelLine = `printf '\\n${doneTag}%s__\\n' $?\n`;

  if (hasBody) {
    const bodyStr = typeof body === "string" ? body : Buffer.from(body).toString("utf-8");
    return (
      `${baseCmd} --data-binary @- <<'${heredocTag}'\n` +
      `${bodyStr}\n` +
      `${heredocTag}\n` +
      sentinelLine
    );
  }

  return `${baseCmd}\n${sentinelLine}`;
}

/**
 * Find the earliest index in `text` that could be the start of `marker` (for zero-latency SSE flushing).
 * Returns the number of characters safe to flush immediately.
 * @param {string} text
 * @param {string} markerPrefix e.g. "\n__DONE_abcd1234_"
 */
export function safeFlushLength(text, markerPrefix) {
  if (!text) return 0;
  // Check if any suffix of `text` matches a prefix of `markerPrefix`
  const maxCheck = Math.min(text.length, markerPrefix.length - 1);
  for (let suffixLen = maxCheck; suffixLen >= 1; suffixLen--) {
    if (text.endsWith(markerPrefix.slice(0, suffixLen))) {
      return text.length - suffixLen;
    }
  }
  return text.length;
}

/**
 * Parse a raw HTTP/1.x response header block into { status, statusText, headers }.
 * @param {string} headerBlock
 */
export function parseHttpHeaderBlock(headerBlock) {
  const lines = headerBlock.split(/\r?\n/);
  const statusLine = lines[0] || "";
  const match = statusLine.match(/^HTTP\/[\d.]+\s+(\d{3})(?:\s+(.*))?$/i);
  const rawStatus = match ? parseInt(match[1], 10) : 502;
  // Guard against malformed non-1xx status codes outside Fetch Response's [200, 599] range
  const status =
    rawStatus >= 100 && rawStatus < 200
      ? rawStatus
      : rawStatus >= 200 && rawStatus <= 599
        ? rawStatus
        : 502;
  const statusText = match && match[2] ? match[2].trim() : "";

  const headers = new Headers();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    const lower = name.toLowerCase();
    // curl already decodes chunked transfer-encoding; keep content-type & custom headers
    if (lower === "transfer-encoding" || lower === "content-length" || lower === "connection") {
      continue;
    }
    try {
      headers.append(name, value);
    } catch {
      // ignore invalid header names/values
    }
  }
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return { status, statusText, headers };
}

/**
 * Single persistent SSH -> kubectl exec -- sh session.
 */
export class Session {
  /** @type {'pending' | 'idle' | 'busy' | 'dead'} */
  state = "pending";
  /** @type {import('node:child_process').ChildProcess | null} */
  proc = null;
  /** Number of consecutive failed spawns/rebuilds before reaching idle. */
  consecutiveRebuildFailures = 0;

  /**
   * @param {{
   *   id: number,
   *   sshConfig: Record<string, any>,
   *   k8sConfig: Record<string, any>,
   *   pod: string,
   *   socketPath: string,
   *   readyTimeoutMs?: number,
   *   spawnFn?: typeof spawn,
   *   sshBinary?: string,
   *   onDead: (session: Session, wasPending: boolean, detail?: string) => void,
   *   onReady: (session: Session) => void,
   * }} opts
   */
  constructor(opts) {
    this.id = opts.id;
    this._sshConfig = opts.sshConfig;
    this._k8sConfig = opts.k8sConfig;
    this._pod = opts.pod;
    this._socketPath = opts.socketPath;
    this._readyTimeoutMs = opts.readyTimeoutMs ?? 10_000;
    this._spawnFn = opts.spawnFn || spawn;
    const resolvedSsh = resolveSshCommand(opts.sshBinary);
    this._sshBinary = resolvedSsh.bin;
    this._sshPrefixArgs = resolvedSsh.prefixArgs;
    this._onDead = opts.onDead;
    this._onReady = opts.onReady;
    this._readyTimer = null;
    this._lastStderr = "";
    this._disposed = false;

    this._spawn();
  }

  setPod(newPod) {
    this._pod = newPod;
  }

  _spawn() {
    if (this._disposed) return;

    const sshArgs = buildSshArgs(this._sshConfig, {
      batchMode: true,
      connectTimeout: 10,
      keepAlive: true,
    });
    const remoteCmd = buildKubectlExecCommand(this._k8sConfig, this._pod);

    let proc;
    try {
      proc = this._spawnFn(this._sshBinary, [...this._sshPrefixArgs, ...sshArgs, remoteCmd], {
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      this.state = "dead";
      this.proc = null;
      this.consecutiveRebuildFailures += 1;
      this._onDead(this, true, err.message);
      return;
    }

    this.proc = proc;
    this.state = "pending";
    this._lastStderr = "";

    let readyBuf = "";
    const readyTag = `__READY_${randomBytes(4).toString("hex")}__`;

    const onStderr = (chunk) => {
      if (this.proc !== proc) return;
      this._lastStderr = (this._lastStderr + chunk.toString("utf-8")).slice(-1024);
    };
    proc.stderr?.on("data", onStderr);

    const onGone = (why) => {
      if (this.proc !== proc) return;
      if (this._readyTimer) {
        clearTimeout(this._readyTimer);
        this._readyTimer = null;
      }
      const wasPending = this.state === "pending";
      this.state = "dead";
      this.proc = null;
      if (wasPending) {
        this.consecutiveRebuildFailures += 1;
      }
      if (!this._disposed) {
        this._onDead(this, wasPending, `${why}${this._lastStderr ? ` (${this._lastStderr.trim()})` : ""}`);
      }
    };

    proc.on("exit", (code, signal) => onGone(`exited (code=${code}, signal=${signal})`));
    proc.on("error", (err) => onGone(`error: ${err.message}`));

    const onProbe = (chunk) => {
      if (this.proc !== proc) return;
      readyBuf += chunk.toString("utf-8");
      if (readyBuf.includes(readyTag)) {
        proc.stdout?.removeListener("data", onProbe);
        if (this._readyTimer) {
          clearTimeout(this._readyTimer);
          this._readyTimer = null;
        }
        if (this.proc === proc && this.state === "pending") {
          this.state = "idle";
          this.consecutiveRebuildFailures = 0;
          this._onReady(this);
        }
      }
    };

    proc.stdout?.on("data", onProbe);
    try {
      proc.stdin?.write(`echo ${readyTag}\n`);
    } catch (err) {
      onGone(`stdin write failed: ${err.message}`);
      return;
    }

    this._readyTimer = setTimeout(() => {
      if (this.proc === proc && this.state === "pending") {
        proc.stdout?.removeListener("data", onProbe);
        this.state = "dead";
        this.proc = null;
        this.consecutiveRebuildFailures += 1;
        try {
          proc.kill();
        } catch {
          // ignore
        }
        if (!this._disposed) {
          this._onDead(this, true, `ready probe timeout (${this._readyTimeoutMs}ms)`);
        }
      }
    }, this._readyTimeoutMs);
  }

  rebuild() {
    if (this._disposed) return;
    if (this._readyTimer) {
      clearTimeout(this._readyTimer);
      this._readyTimer = null;
    }
    const oldProc = this.proc;
    this.proc = null;
    if (oldProc) {
      try {
        oldProc.kill();
      } catch {
        // ignore
      }
    }
    this._spawn();
  }

  /**
   * Immediately kill this session without waiting for graceful exit.
   * Used on abort/cancel/timeout or disposal so leftover curl output never corrupts subsequent requests.
   */
  kill(permanent = false) {
    if (permanent) {
      this._disposed = true;
    }
    this.state = "dead";
    if (this._readyTimer) {
      clearTimeout(this._readyTimer);
      this._readyTimer = null;
    }
    const p = this.proc;
    this.proc = null;
    if (p) {
      try {
        p.kill();
      } catch {
        // ignore
      }
    }
  }
}

/**
 * SessionPool manages N persistent Sessions with pod-drift self-healing.
 */
export class SessionPool {
  /** @type {Session[]} */
  sessions = [];
  /** @type {Array<{ resolve: Function, reject: Function, onAbort?: Function, signal?: AbortSignal }>} */
  waitQueue = [];
  /** @type {string} */
  pod;
  /** @type {boolean} */
  disposed = false;

  /**
   * @param {Record<string, any>} envConfig
   * @param {string} pod
   * @param {{
   *   readyTimeoutMs?: number,
   *   rebuildBackoffMs?: number,
   *   podDriftThreshold?: number,
   *   spawnFn?: typeof spawn,
   *   sshBinary?: string,
   *   discoverPodFn?: typeof discoverPod,
   *   onPodRediscovered?: (oldPod: string, newPod: string) => void,
   * }} [opts]
   */
  constructor(envConfig, pod, opts = {}) {
    this.envConfig = envConfig;
    this.pod = pod;
    this._readyTimeoutMs = opts.readyTimeoutMs ?? 10_000;
    this._rebuildBackoffMs = opts.rebuildBackoffMs ?? 250;
    this._podDriftThreshold = opts.podDriftThreshold ?? 2;
    this._spawnFn = opts.spawnFn || spawn;
    this._sshBinary = opts.sshBinary;
    this._discoverPodFn = opts.discoverPodFn || discoverPod;
    this._onPodRediscovered = opts.onPodRediscovered || null;
    this._rediscoverPromise = null;
    this._rediscoverFailures = 0;
    this._rebuildTimers = new Set();

    const count = Math.max(1, Number(envConfig.poolSize) || 2);
    for (let i = 0; i < count; i++) {
      const s = new Session({
        id: i,
        sshConfig: envConfig.ssh,
        k8sConfig: envConfig.k8s,
        pod,
        socketPath: envConfig.socketPath,
        readyTimeoutMs: this._readyTimeoutMs,
        spawnFn: this._spawnFn,
        sshBinary: this._sshBinary,
        onDead: (session, wasPending, detail) => this._handleSessionDead(session, wasPending, detail),
        onReady: () => this._dispatchWaiters(),
      });
      this.sessions.push(s);
    }
  }

  _dispatchWaiters() {
    if (this.disposed) return;
    while (this.waitQueue.length > 0) {
      const idle = this.sessions.find((s) => s.state === "idle");
      if (!idle) break;
      const waiter = this.waitQueue.shift();
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      idle.state = "busy";
      waiter.resolve(idle);
    }
  }

  /**
   * Handle session death.
   * When a session fails to rebuild >= podDriftThreshold (default 2) consecutive times,
   * automatically re-run discoverPod() to heal K8s Pod drift before rebuilding.
   *
   * @param {Session} session
   * @param {boolean} wasPending
   * @param {string} [detail]
   */
  _handleSessionDead(session, wasPending, detail) {
    if (this.disposed) return;

    if (wasPending && session.consecutiveRebuildFailures >= this._podDriftThreshold) {
      this._rediscoverAndRebuild(session, detail);
      return;
    }

    const delay = wasPending
      ? Math.min(2000, this._rebuildBackoffMs * Math.max(1, session.consecutiveRebuildFailures))
      : 0;

    if (delay <= 0) {
      session.rebuild();
      this._dispatchWaiters();
      return;
    }

    const timer = setTimeout(() => {
      this._rebuildTimers.delete(timer);
      if (this.disposed || session.state !== "dead") return;
      session.rebuild();
      this._dispatchWaiters();
    }, delay);
    timer.unref?.();
    this._rebuildTimers.add(timer);
  }

  /**
   * Trigger explicit async rebuild for a session that was forcibly killed (abort/timeout).
   * @param {Session} session
   */
  triggerRebuild(session) {
    if (this.disposed) return;
    session.rebuild();
    this._dispatchWaiters();
  }

  async _rediscoverAndRebuild(session, detail) {
    if (this.disposed) return;
    if (!this._rediscoverPromise) {
      this._rediscoverPromise = (async () => {
        const oldPod = this.pod;
        try {
          const { pod: newPod } = await this._discoverPodFn(
            this.envConfig.ssh,
            this.envConfig.k8s,
            {
              spawnFn: this._spawnFn,
              sshBinary: this._sshBinary,
            }
          );
          if (!this.disposed && newPod) {
            this.pod = newPod;
            this._rediscoverFailures = 0;
            for (const s of this.sessions) {
              s.setPod(newPod);
            }
            if (oldPod !== newPod && this._onPodRediscovered) {
              this._onPodRediscovered(oldPod, newPod);
            }
          }
        } catch (err) {
          this._rediscoverFailures += 1;
          console.error(
            `[magpie-portal] Pod drift re-discovery failed (${detail || err.message})`
          );
        } finally {
          this._rediscoverPromise = null;
        }
      })();
    }

    await this._rediscoverPromise;
    if (this.disposed) return;

    // Reset counter so after pod refresh we try fresh before rediscovering again
    session.consecutiveRebuildFailures = 0;
    const backoffMs =
      this._rediscoverFailures > 0
        ? Math.min(15_000, this._rebuildBackoffMs * Math.pow(2, Math.min(6, this._rediscoverFailures)))
        : this._rebuildBackoffMs;
    const timer = setTimeout(() => {
      this._rebuildTimers.delete(timer);
      if (this.disposed || session.state !== "dead") return;
      session.rebuild();
      this._dispatchWaiters();
    }, backoffMs);
    timer.unref?.();
    this._rebuildTimers.add(timer);
  }

  /**
   * Wait until at least one session reaches idle.
   * @param {number} [timeoutMs=20000]
   */
  async waitForReady(timeoutMs = 20_000) {
    const start = Date.now();
    while (!this.disposed && Date.now() - start < timeoutMs) {
      if (this.sessions.some((s) => s.state === "idle")) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  }

  /**
   * Acquire an idle session, respecting AbortSignal while queued.
   * @param {AbortSignal} [signal]
   * @returns {Promise<Session>}
   */
  acquire(signal) {
    if (this.disposed) {
      return Promise.reject(new Error("连接池已销毁"));
    }
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }

    const idle = this.sessions.find((s) => s.state === "idle");
    if (idle) {
      idle.state = "busy";
      return Promise.resolve(idle);
    }

    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, onAbort: null };
      if (signal) {
        waiter.onAbort = () => {
          const idx = this.waitQueue.indexOf(waiter);
          if (idx !== -1) this.waitQueue.splice(idx, 1);
          reject(createAbortError());
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waitQueue.push(waiter);
    });
  }

  release(session) {
    if (this.disposed) return;
    if (session.state !== "dead") {
      session.state = "idle";
    }
    this._dispatchWaiters();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const timer of this._rebuildTimers) {
      clearTimeout(timer);
    }
    this._rebuildTimers.clear();

    while (this.waitQueue.length > 0) {
      const waiter = this.waitQueue.shift();
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      waiter.reject(new Error("连接池已关闭"));
    }

    for (const session of this.sessions) {
      session.kill(true);
    }
    this.sessions = [];
  }
}

/**
 * K8sUnixSocketTransport implements the unified Transport interface:
 *   init(): Promise<void>
 *   send({ method, path, headers, body, signal }): Promise<Response>
 *   dispose(): Promise<void>
 */
export class K8sUnixSocketTransport {
  /**
   * @param {string} envId
   * @param {Record<string, any>} envConfig
   * @param {Record<string, any>} [options]
   */
  constructor(envId, envConfig, options = {}) {
    this.envId = envId;
    this.envConfig = envConfig;
    this.options = options;
    /** @type {SessionPool | null} */
    this.pool = null;
    /** @type {string | null} */
    this.pod = null;
    this._initialized = false;
    this._disposed = false;
  }

  /**
   * Non-interactive initialization:
   * 1. Probe SSH key auth (BatchMode=yes — never prompts for TTY password).
   * 2. Discover Running K8s Pod.
   * 3. Warm up SessionPool and wait for at least 1 session ready.
   */
  async init() {
    if (this._initialized && this.pool && !this.pool.disposed) return;
    if (this._disposed) {
      throw new Error(`环境 "${this.envId}" 的传输实例已销毁`);
    }

    // 1. Non-interactive SSH key auth probe
    const auth = await probeKeyAuth(this.envConfig.ssh, {
      spawnFn: this.options.spawnFn,
      sshBinary: this.options.sshBinary,
      timeoutMs: this.options.authTimeoutMs ?? 15_000,
    });

    if (!auth.ok) {
      const err = new Error(
        `[${this.envId}] ${auth.reason}。${auth.hint}`
      );
      err.code = "SSH_AUTH_FAILED";
      err.category = auth.category;
      err.hint = auth.hint;
      throw err;
    }

    // 2. Discover K8s Pod
    const discoverFn = this.options.discoverPodFn || discoverPod;
    const { pod } = await discoverFn(this.envConfig.ssh, this.envConfig.k8s, {
      spawnFn: this.options.spawnFn,
      sshBinary: this.options.sshBinary,
    });
    this.pod = pod;

    // 3. Create SessionPool and wait for readiness
    this.pool = new SessionPool(this.envConfig, pod, {
      readyTimeoutMs: this.options.readyTimeoutMs ?? 10_000,
      rebuildBackoffMs: this.options.rebuildBackoffMs ?? 250,
      podDriftThreshold: this.options.podDriftThreshold ?? 2,
      spawnFn: this.options.spawnFn,
      sshBinary: this.options.sshBinary,
      discoverPodFn: discoverFn,
      onPodRediscovered: (_oldPod, newPod) => {
        this.pod = newPod;
        if (this.options.onPodRediscovered) {
          this.options.onPodRediscovered(_oldPod, newPod);
        }
      },
    });

    const ready = await this.pool.waitForReady(this.options.poolReadyTimeoutMs ?? 20_000);
    if (!ready) {
      this.pool.dispose();
      this.pool = null;
      const err = new Error(
        `[${this.envId}] SSH 会话池在超时时间内未能就绪（Pod: ${pod}）。请检查容器内是否存在 sh 且 kubectl exec 正常。`
      );
      err.code = "POOL_READY_TIMEOUT";
      throw err;
    }

    this._initialized = true;
  }

  /**
   * Send an HTTP request through the SSH/kubectl/curl unix-socket session pool,
   * returning a standard Web Response backed by a ReadableStream (full SSE support).
   *
   * @param {{ method?: string, path: string, headers?: Record<string, string>, body?: string | Uint8Array | null, signal?: AbortSignal }} req
   * @returns {Promise<Response>}
   */
  async send(req) {
    if (!this._initialized || !this.pool || this.pool.disposed) {
      await this.init();
    }

    const pool = this.pool;
    const signal = req.signal;
    if (signal?.aborted) {
      throw createAbortError();
    }

    const session = await pool.acquire(signal);
    if (session.state === "dead" || !session.proc || !session.proc.stdin || !session.proc.stdout) {
      pool.release(session);
      const err = new Error(`[${this.envId}] 获取到不可用的 SSH 会话，请重试。`);
      err.code = "SESSION_DEAD";
      throw err;
    }

    const proc = session.proc;
    const rand = randomBytes(4).toString("hex");
    const heredocTag = `__EOF_${rand}__`;
    const doneTag = `__DONE_${rand}_`;
    const sentinelPrefix = `\n${doneTag}`;
    const sentinelRegex = new RegExp(`(?:^|\\r?\\n)${doneTag}(\\d+)__[\\r\\n\\s]*$`);

    // Merge headers case-insensitively with envConfig.headers taking precedence over incoming req.headers
    const mergedByLower = new Map();
    for (const [k, v] of Object.entries(req.headers || {})) {
      const key = String(k).trim();
      if (!key) continue;
      mergedByLower.set(key.toLowerCase(), [key, String(v)]);
    }
    for (const [k, v] of Object.entries(this.envConfig.headers || {})) {
      const key = String(k).trim();
      if (!key) continue;
      mergedByLower.set(key.toLowerCase(), [key, String(v)]);
    }
    const mergedHeaders = Object.fromEntries(mergedByLower.values());

    const fullPath = buildFullRequestPath(this.envConfig.apiPath, req.path);
    const timeoutMs = Number(this.envConfig.requestTimeoutMs) || 600_000;
    const curlCmd = buildCurlShellCommand({
      method: req.method || "POST",
      socketPath: this.envConfig.socketPath,
      fullPath,
      headers: mergedHeaders,
      body: req.body,
      timeoutSec: Math.ceil(timeoutMs / 1000),
      heredocTag,
      doneTag,
    });

    return new Promise((resolveResponse, rejectResponse) => {
      let headersResolved = false;
      let finished = false;
      let buffer = "";
      /** @type {ReadableStreamDefaultController<Uint8Array> | null} */
      let streamController = null;
      const encoder = new TextEncoder();

      const cleanupListeners = () => {
        clearTimeout(reqTimer);
        proc.stdout?.removeListener("data", onStdoutData);
        proc.removeListener("exit", onProcExit);
        proc.removeListener("error", onProcError);
        if (signal) {
          signal.removeEventListener("abort", onClientAbort);
        }
      };

      const abortAndKillSession = (err) => {
        if (finished) return;
        finished = true;
        cleanupListeners();
        // Immediately kill session & asynchronously rebuild so leftover curl output never pollutes next request
        session.kill();
        pool.triggerRebuild(session);

        if (!headersResolved) {
          rejectResponse(err);
        } else if (streamController) {
          try {
            streamController.error(err);
          } catch {
            // stream may already be closed/cancelled
          }
        }
      };

      const finishSuccess = (curlExitCode) => {
        if (finished) return;
        finished = true;
        cleanupListeners();

        if (!headersResolved) {
          // curl exited before producing an HTTP response (e.g., socket unreachable)
          pool.release(session);
          const hint =
            CURL_EXIT_HINTS[curlExitCode] ||
            `请检查 Pod 内服务是否正常运行，socketPath=${this.envConfig.socketPath}。`;
          const err = new Error(
            `[${this.envId}] Pod 内 curl 请求失败（退出码 ${curlExitCode}）：${hint}`
          );
          err.code = "CURL_FAILED";
          err.curlExitCode = curlExitCode;
          rejectResponse(err);
          return;
        }

        if (buffer.length > 0 && streamController) {
          try {
            streamController.enqueue(encoder.encode(buffer));
          } catch {
            // ignore if cancelled
          }
          buffer = "";
        }
        if (streamController) {
          try {
            streamController.close();
          } catch {
            // ignore if already closed
          }
        }
        pool.release(session);
      };

      const onClientAbort = () => {
        abortAndKillSession(createAbortError(`[${this.envId}] 请求已被客户端中断`));
      };

      if (signal) {
        if (signal.aborted) {
          onClientAbort();
          return;
        }
        signal.addEventListener("abort", onClientAbort, { once: true });
      }

      const onProcExit = (code) => {
        if (finished) return;
        finished = true;
        cleanupListeners();
        const err = new Error(`[${this.envId}] SSH 会话在请求期间意外断开 (code=${code})`);
        err.code = "SESSION_INTERRUPTED";
        if (!headersResolved) {
          rejectResponse(err);
        } else if (streamController) {
          try {
            streamController.error(err);
          } catch {
            // ignore
          }
        }
      };

      const onProcError = (err) => {
        if (finished) return;
        finished = true;
        cleanupListeners();
        if (!headersResolved) {
          rejectResponse(err);
        } else if (streamController) {
          try {
            streamController.error(err);
          } catch {
            // ignore
          }
        }
      };

      const enqueueBodyChunk = () => {
        if (!streamController || finished) return;

        const match = buffer.match(sentinelRegex);
        if (match) {
          const curlExitCode = parseInt(match[1], 10);
          const sentinelIndex = buffer.lastIndexOf(match[0]);
          const before = sentinelIndex > 0 ? buffer.slice(0, sentinelIndex) : "";
          if (before.length > 0) {
            try {
              streamController.enqueue(encoder.encode(before));
            } catch {
              // ignore
            }
          }
          buffer = "";
          finishSuccess(curlExitCode);
          return;
        }

        // Also handle case where sentinel appeared followed by trailing data (unlikely, but defensive)
        const directIdx = buffer.indexOf(sentinelPrefix);
        if (directIdx !== -1) {
          const tail = buffer.slice(directIdx);
          const innerMatch = tail.match(new RegExp(`^\\n${doneTag}(\\d+)__`));
          if (innerMatch) {
            const before = buffer.slice(0, directIdx);
            if (before.length > 0) {
              try {
                streamController.enqueue(encoder.encode(before));
              } catch {
                // ignore
              }
            }
            buffer = "";
            finishSuccess(parseInt(innerMatch[1], 10));
            return;
          }
        }

        const flushLen = safeFlushLength(buffer, sentinelPrefix);
        if (flushLen > 0) {
          const toFlush = buffer.slice(0, flushLen);
          buffer = buffer.slice(flushLen);
          try {
            streamController.enqueue(encoder.encode(toFlush));
          } catch {
            // ignore
          }
        }
      };

      const onStdoutData = (chunk) => {
        if (finished) return;
        buffer += chunk.toString("utf-8");

        // Parse HTTP headers (skip any 1xx interim responses like 100 Continue)
        while (!headersResolved) {
          // Check if curl failed before printing HTTP headers and already emitted doneTag
          const preMatch = buffer.match(sentinelRegex);
          if (preMatch && !buffer.startsWith("HTTP/")) {
            const exitCode = parseInt(preMatch[1], 10);
            buffer = "";
            finishSuccess(exitCode);
            return;
          }

          let sepLen = 4;
          let headerEnd = buffer.indexOf("\r\n\r\n");
          if (headerEnd === -1) {
            headerEnd = buffer.indexOf("\n\n");
            sepLen = 2;
          }
          if (headerEnd === -1) return;

          const headerBlock = buffer.slice(0, headerEnd);
          buffer = buffer.slice(headerEnd + sepLen);

          // Skip leading non-HTTP noise if any, or check HTTP status line
          const httpStart = headerBlock.indexOf("HTTP/");
          const cleanHeaderBlock = httpStart > 0 ? headerBlock.slice(httpStart) : headerBlock;
          const parsed = parseHttpHeaderBlock(cleanHeaderBlock);

          if (parsed.status >= 100 && parsed.status < 200) {
            continue;
          }

          headersResolved = true;
          const bodyStream = new ReadableStream({
            start: (controller) => {
              streamController = controller;
            },
            cancel: () => {
              // Consumer cancelled the stream mid-response: kill session immediately & rebuild
              if (!finished) {
                finished = true;
                cleanupListeners();
                session.kill();
                pool.triggerRebuild(session);
              }
            },
          });

          const response = new Response(bodyStream, {
            status: parsed.status,
            statusText: parsed.statusText,
            headers: parsed.headers,
          });
          resolveResponse(response);
        }

        enqueueBodyChunk();
      };

      const reqTimer = setTimeout(() => {
        const err = new Error(
          `[${this.envId}] 请求超时（超过 ${Math.round(timeoutMs / 1000)} 秒），已重置底层 SSH 会话。`
        );
        err.code = "REQUEST_TIMEOUT";
        abortAndKillSession(err);
      }, timeoutMs);

      proc.stdout.on("data", onStdoutData);
      proc.on("exit", onProcExit);
      proc.on("error", onProcError);

      try {
        proc.stdin.write(curlCmd);
      } catch (err) {
        const writeErr = new Error(`[${this.envId}] 写入 SSH 会话 stdin 失败：${err.message}`);
        writeErr.code = "SESSION_WRITE_ERROR";
        abortAndKillSession(writeErr);
      }
    });
  }

  async dispose() {
    this._disposed = true;
    this._initialized = false;
    if (this.pool) {
      this.pool.dispose();
      this.pool = null;
    }
  }
}

// Register built-in k8s-unix-socket transport
registerTransport(
  "k8s-unix-socket",
  (envId, envConfig, options) => new K8sUnixSocketTransport(envId, envConfig, options),
  {
    label: "K8s Unix Socket (SSH + kubectl exec)",
    description: "通过 SSH 会话池连接宿主机/跳板机，执行 kubectl exec 与 Pod 内 Unix Socket 通信。",
    implemented: true,
  }
);
