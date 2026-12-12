// transports/base.mjs — Shared SSH helpers (arg builder, key auth probe, keygen, pubkey read)

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { expandTilde } from "../config.mjs";

export const SSH_PROBE_MARKER = "__MAGPIE_SSH_OK__";

/**
 * Return ~/.ssh directory path.
 */
export function sshDir() {
  return join(homedir(), ".ssh");
}

/**
 * Default ed25519 private key path (~/.ssh/id_ed25519).
 */
export function defaultKeyPath() {
  return join(sshDir(), "id_ed25519");
}

/**
 * Default ed25519 public key path (~/.ssh/id_ed25519.pub).
 */
export function defaultPubKeyPath() {
  return defaultKeyPath() + ".pub";
}

/**
 * POSIX single-quote escaping for safe remote shell argument passing.
 * @param {string} value
 * @returns {string}
 */
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/**
 * Build CLI arguments for `ssh` from an environment's ssh config.
 * Supports port (-p), identityFile (-i), jump host (-J), and BatchMode=yes.
 *
 * @param {{ host?: string, port?: number, identityFile?: string, jump?: string }} sshConfig
 * @param {{ batchMode?: boolean, connectTimeout?: number, extraOptions?: string[], keepAlive?: boolean }} [opts]
 * @returns {string[]}
 */
export function buildSshArgs(sshConfig = {}, opts = {}) {
  const batchMode = opts.batchMode !== false;
  const connectTimeout = opts.connectTimeout ?? 10;
  const keepAlive = opts.keepAlive !== false;

  const args = [
    "-o", "StrictHostKeyChecking=no",
    "-o", `ConnectTimeout=${connectTimeout}`,
  ];

  if (batchMode) {
    args.push("-o", "BatchMode=yes");
  }

  if (keepAlive) {
    args.push("-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=3");
  }

  const port = Number(sshConfig.port);
  if (Number.isInteger(port) && port > 0 && port !== 22) {
    args.push("-p", String(port));
  }

  if (sshConfig.identityFile && sshConfig.identityFile.trim()) {
    const resolvedKey = expandTilde(sshConfig.identityFile.trim());
    args.push("-i", resolvedKey, "-o", "IdentitiesOnly=yes");
  }

  if (sshConfig.jump && sshConfig.jump.trim()) {
    args.push("-J", sshConfig.jump.trim());
  }

  if (Array.isArray(opts.extraOptions) && opts.extraOptions.length > 0) {
    args.push(...opts.extraOptions);
  }

  if (sshConfig.host && sshConfig.host.trim()) {
    args.push(sshConfig.host.trim());
  }

  return args;
}

/**
 * Resolve SSH executable and optional prefix args (supports MAGPIE_PORTAL_SSH_BIN / MAGPIE_PORTAL_SSH_ARGS for testing).
 * @param {string} [overrideBin]
 * @returns {{ bin: string, prefixArgs: string[] }}
 */
export function resolveSshCommand(overrideBin) {
  const bin = overrideBin || process.env.MAGPIE_PORTAL_SSH_BIN || "ssh";
  let prefixArgs = [];
  if (!overrideBin && process.env.MAGPIE_PORTAL_SSH_ARGS) {
    try {
      const parsed = JSON.parse(process.env.MAGPIE_PORTAL_SSH_ARGS);
      if (Array.isArray(parsed)) prefixArgs = parsed.map(String);
    } catch {
      prefixArgs = process.env.MAGPIE_PORTAL_SSH_ARGS.split(/\s+/).filter(Boolean);
    }
  }
  return { bin, prefixArgs };
}

/**
 * Run a one-shot command over SSH asynchronously using BatchMode=yes.
 * Never prompts for interactive passwords.
 *
 * @param {Record<string, any>} sshConfig
 * @param {string[]} remoteArgs
 * @param {{ timeoutMs?: number, connectTimeout?: number, spawnFn?: typeof spawn, sshBinary?: string }} [opts]
 * @returns {Promise<{ code: number | null, signal: NodeJS.Signals | null, stdout: string, stderr: string, timedOut: boolean }>}
 */
export function runSshCommand(sshConfig, remoteArgs, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const spawnFn = opts.spawnFn || spawn;
  const { bin: sshBinary, prefixArgs } = resolveSshCommand(opts.sshBinary);
  const sshArgs = buildSshArgs(sshConfig, {
    batchMode: true,
    connectTimeout: opts.connectTimeout ?? 10,
    keepAlive: false,
  });

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    let child;
    try {
      child = spawnFn(sshBinary, [...prefixArgs, ...sshArgs, ...remoteArgs], {
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      finish({
        code: -1,
        signal: null,
        stdout: "",
        stderr: err.message,
        timedOut: false,
      });
      return;
    }

    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString("utf-8");
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString("utf-8");
    });

    child.on("error", (err) => {
      finish({
        code: -1,
        signal: null,
        stdout,
        stderr: stderr ? `${stderr}\n${err.message}` : err.message,
        timedOut,
      });
    });

    child.on("close", (code, signal) => {
      finish({ code, signal, stdout, stderr, timedOut });
    });

    timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish({
        code: -1,
        signal: "SIGTERM",
        stdout,
        stderr: stderr || `SSH command timed out after ${timeoutMs}ms`,
        timedOut: true,
      });
    }, timeoutMs);
  });
}

/**
 * Diagnose an SSH failure stderr into a clear Chinese reason and actionable hint.
 * @param {string} stderr
 * @param {boolean} timedOut
 * @param {Record<string, any>} sshConfig
 */
export function diagnoseSshFailure(stderr = "", timedOut = false, sshConfig = {}) {
  const lower = stderr.toLowerCase();
  const host = sshConfig.host || "(未填写)";

  if (timedOut || lower.includes("timed out") || lower.includes("operation timed out")) {
    return {
      category: "timeout",
      reason: `连接 ${host} 超时`,
      hint: "请检查内网 VPN/网络是否连通、IP 与端口是否正确，或是否需要在高级选项中配置跳板机 (ProxyJump)。",
    };
  }
  if (
    lower.includes("permission denied") ||
    lower.includes("publickey") ||
    lower.includes("authentication failed")
  ) {
    return {
      category: "auth",
      reason: `SSH 免密认证未通过 (${host})`,
      hint: "请按照页面中的「SSH 免密配置引导」，将本机公钥写入远端 ~/.ssh/authorized_keys（确保 ~/.ssh 权限为 700、authorized_keys 为 600），然后点击「重新检测」。",
    };
  }
  if (lower.includes("connection refused")) {
    return {
      category: "refused",
      reason: `目标主机拒绝连接 (${host}:${sshConfig.port || 22})`,
      hint: "请确认目标机器 sshd 已启动，且 SSH 端口号填写正确。",
    };
  }
  if (
    lower.includes("could not resolve hostname") ||
    lower.includes("name or service not known") ||
    lower.includes("no such host")
  ) {
    return {
      category: "dns",
      reason: `无法解析主机名 (${host})`,
      hint: "请检查 SSH 主机地址拼写（格式如 root@10.176.225.12），或改用 IP 地址直连。",
    };
  }
  if (lower.includes("no such file") && sshConfig.identityFile) {
    return {
      category: "keyfile",
      reason: `指定的私钥文件不存在 (${sshConfig.identityFile})`,
      hint: "请检查高级选项中的私钥路径是否正确，或留空使用默认 ~/.ssh/id_ed25519。",
    };
  }
  if (lower.includes("enoent") || lower.includes("not recognized")) {
    return {
      category: "missing-ssh",
      reason: "本机未找到 ssh 命令",
      hint: "请安装 OpenSSH Client 并确保 ssh 在系统 PATH 中可用。",
    };
  }
  return {
    category: "unknown",
    reason: `SSH 连接失败：${stderr.trim().split(/\r?\n/)[0] || "未知错误"}`,
    hint: "请检查网络连通性、SSH 地址及免密公钥配置，可在终端手动执行 ssh -v 排查。",
  };
}

/**
 * Probe whether non-interactive key-based SSH auth works for the given SSH config.
 * Uses BatchMode=yes so ssh never prompts for a password.
 *
 * @param {Record<string, any>} sshConfig
 * @param {{ timeoutMs?: number, spawnFn?: typeof spawn, sshBinary?: string }} [opts]
 * @returns {Promise<{ ok: boolean, latencyMs: number, category?: string, reason?: string, hint?: string, stderr: string }>}
 */
export async function probeKeyAuth(sshConfig, opts = {}) {
  const start = Date.now();
  if (!sshConfig || !sshConfig.host || !sshConfig.host.trim()) {
    return {
      ok: false,
      latencyMs: 0,
      category: "config",
      reason: "未配置 SSH 主机地址 (ssh.host)",
      hint: "请先填写 SSH 主机地址，例如 root@10.176.225.12。",
      stderr: "",
    };
  }

  const res = await runSshCommand(sshConfig, ["echo", SSH_PROBE_MARKER], {
    timeoutMs: opts.timeoutMs ?? 15_000,
    connectTimeout: 8,
    spawnFn: opts.spawnFn,
    sshBinary: opts.sshBinary,
  });

  const latencyMs = Date.now() - start;
  if (res.code === 0 && res.stdout.includes(SSH_PROBE_MARKER)) {
    return {
      ok: true,
      latencyMs,
      stderr: res.stderr.trim(),
    };
  }

  const diag = diagnoseSshFailure(res.stderr, res.timedOut, sshConfig);
  return {
    ok: false,
    latencyMs,
    ...diag,
    stderr: res.stderr.trim(),
  };
}

/**
 * Resolve private & public key paths based on optional custom identityFile.
 * @param {string} [identityFile]
 */
export function resolveKeyPaths(identityFile) {
  if (identityFile && identityFile.trim()) {
    const keyPath = expandTilde(identityFile.trim());
    const pubPath = keyPath.endsWith(".pub") ? keyPath : `${keyPath}.pub`;
    return { keyPath: keyPath.replace(/\.pub$/, ""), pubPath };
  }
  return { keyPath: defaultKeyPath(), pubPath: defaultPubKeyPath() };
}

/**
 * Read the local SSH public key if present.
 * @param {string} [identityFile]
 * @returns {{ exists: boolean, keyPath: string, pubPath: string, publicKey: string }}
 */
export function readPublicKey(identityFile) {
  const { keyPath, pubPath } = resolveKeyPaths(identityFile);
  if (!existsSync(pubPath)) {
    return { exists: false, keyPath, pubPath, publicKey: "" };
  }
  const publicKey = readFileSync(pubPath, "utf-8").trim();
  return { exists: Boolean(publicKey), keyPath, pubPath, publicKey };
}

/**
 * Ensure an ed25519 SSH key pair exists locally. Generates one via ssh-keygen if missing.
 * Uses array arguments (no shell) so empty passphrase `-N ""` works reliably on Windows & POSIX.
 *
 * @param {string} [customKeyPath]
 * @returns {{ created: boolean, keyPath: string, pubPath: string, publicKey: string }}
 */
export function ensureSshKey(customKeyPath) {
  const { keyPath, pubPath } = resolveKeyPaths(customKeyPath);
  if (existsSync(keyPath) && existsSync(pubPath)) {
    return {
      created: false,
      keyPath,
      pubPath,
      publicKey: readFileSync(pubPath, "utf-8").trim(),
    };
  }

  const dir = sshDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const res = spawnSync(
    "ssh-keygen",
    ["-t", "ed25519", "-N", "", "-f", keyPath, "-q"],
    { encoding: "utf-8", stdio: "pipe" }
  );

  if (res.error) {
    throw new Error(`无法运行 ssh-keygen：${res.error.message}。请确认系统已安装 OpenSSH。`);
  }
  if (res.status !== 0) {
    throw new Error(
      `ssh-keygen 生成密钥失败 (exit ${res.status})：${(res.stderr || res.stdout || "").trim()}`
    );
  }

  return {
    created: true,
    keyPath,
    pubPath,
    publicKey: readFileSync(pubPath, "utf-8").trim(),
  };
}

/**
 * Build copy-pasteable remote install commands for the UI SSH onboarding guide.
 * @param {Record<string, any>} sshConfig
 * @param {string} pubKey
 */
export function buildRemoteInstallCommands(sshConfig = {}, pubKey = "") {
  const cleanKey = String(pubKey || "").trim();
  const host = (sshConfig.host || "<user@host>").trim();
  const remoteSnippet =
    `mkdir -p ~/.ssh && chmod 700 ~/.ssh && ` +
    `(grep -qxF '${cleanKey}' ~/.ssh/authorized_keys 2>/dev/null || echo '${cleanKey}' >> ~/.ssh/authorized_keys) && ` +
    `chmod 600 ~/.ssh/authorized_keys && echo "SSH_KEY_INSTALLED_OK"`;

  const sshFlags = [];
  const port = Number(sshConfig.port);
  if (Number.isInteger(port) && port > 0 && port !== 22) {
    sshFlags.push(`-p ${port}`);
  }
  if (sshConfig.jump && sshConfig.jump.trim()) {
    sshFlags.push(`-J ${sshConfig.jump.trim()}`);
  }
  const flagStr = sshFlags.length > 0 ? `${sshFlags.join(" ")} ` : "";
  const localOneLiner = `ssh ${flagStr}${host} "${remoteSnippet.replace(/"/g, '\\"')}"`;

  return {
    localOneLiner,
    remoteSnippet,
  };
}
