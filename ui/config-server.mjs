// ui/config-server.mjs — Local visual configuration web UI & management API for magpie-portal
// Single-file embedded HTML/CSS/JS (zero frontend build step, works fully offline).

import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import {
  ConfigStore,
  createDefaultEnvironment,
  exportConfig,
  mergeImportedConfig,
  normalizeConfig,
  normalizeEnvironment,
  previewImport,
  validateConfig,
} from "../config.mjs";
import {
  buildRemoteInstallCommands,
  ensureSshKey,
  probeKeyAuth,
  readPublicKey,
} from "../transports/base.mjs";
import { createTransport, listTransportTypes } from "../transports/registry.mjs";
import { discoverPod } from "../transports/k8s-unix-socket.mjs";

const MAX_BODY_BYTES = 2 * 1024 * 1024;

/**
 * Read and parse JSON request body from an IncomingMessage.
 * @param {import('node:http').IncomingMessage} req
 */
async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("请求体过大（超过 2MB）");
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf-8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function sendJson(res, status, data, closeConn = false) {
  const body = JSON.stringify(data);
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  };
  if (closeConn) {
    headers.Connection = "close";
  }
  res.writeHead(status, headers);
  res.end(body);
}

function writeNdjson(res, payload) {
  if (!res.writableEnded) {
    res.write(JSON.stringify(payload) + "\n");
  }
}

/**
 * Run the 3-step connectivity test for an environment, emitting NDJSON progress updates:
 *   Step 1: SSH connectivity & non-interactive key auth
 *   Step 2: K8s Running Pod discovery
 *   Step 3: Model chat completion self-test
 */
async function handleConnectivityTest(envId, rawEnv, res, transportOptions = {}) {
  res.writeHead(200, {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Accel-Buffering": "no",
  });

  const env = normalizeEnvironment(rawEnv);

  // Step 1: SSH connectivity & key auth
  writeNdjson(res, {
    step: 1,
    name: "SSH 连通与免密校验",
    status: "running",
    detail: `正在使用非交互模式 (BatchMode=yes) 连接 ${env.ssh.host || "(未填写)"}...`,
  });

  const sshRes = await probeKeyAuth(env.ssh, {
    spawnFn: transportOptions.spawnFn,
    sshBinary: transportOptions.sshBinary,
    timeoutMs: 15_000,
  });

  if (!sshRes.ok) {
    writeNdjson(res, {
      step: 1,
      name: "SSH 连通与免密校验",
      status: "failed",
      latencyMs: sshRes.latencyMs,
      error: sshRes.reason,
      hint: sshRes.hint,
      category: sshRes.category,
      needSshGuide: sshRes.category === "auth" || sshRes.category === "keyfile",
    });
    writeNdjson(res, { step: 2, name: "K8s Pod 实例发现", status: "skipped", detail: "等待前置 SSH 校验通过" });
    writeNdjson(res, { step: 3, name: "模型对话自检", status: "skipped", detail: "等待前置步骤通过" });
    writeNdjson(res, { done: true, ok: false });
    res.end();
    return;
  }

  writeNdjson(res, {
    step: 1,
    name: "SSH 连通与免密校验",
    status: "passed",
    latencyMs: sshRes.latencyMs,
    detail: `免密认证通过（${env.ssh.host}，耗时 ${sshRes.latencyMs}ms）`,
  });

  // Step 2: K8s Pod Discovery
  writeNdjson(res, {
    step: 2,
    name: "K8s Pod 实例发现",
    status: "running",
    detail: `正在查询 namespace=${env.k8s.namespace}，selector=${env.k8s.podSelector}...`,
  });

  let podName = "";
  try {
    const discoverFn = transportOptions.discoverPodFn || discoverPod;
    const podRes = await discoverFn(env.ssh, env.k8s, {
      spawnFn: transportOptions.spawnFn,
      sshBinary: transportOptions.sshBinary,
    });
    podName = podRes.pod;
    writeNdjson(res, {
      step: 2,
      name: "K8s Pod 实例发现",
      status: "passed",
      latencyMs: podRes.latencyMs,
      pod: podName,
      detail: `成功发现运行中的 Pod：${podName}（耗时 ${podRes.latencyMs}ms）`,
    });
  } catch (err) {
    writeNdjson(res, {
      step: 2,
      name: "K8s Pod 实例发现",
      status: "failed",
      error: err.message,
      hint:
        err.hint ||
        `请登录远端执行 kubectl get pods -n ${env.k8s.namespace || "<ns>"} --show-labels 核对命名空间与标签选择器。`,
    });
    writeNdjson(res, { step: 3, name: "模型对话自检", status: "skipped", detail: "等待 K8s Pod 发现通过" });
    writeNdjson(res, { done: true, ok: false });
    res.end();
    return;
  }

  // Step 3: Model Chat Completion Self-Test
  const testModel = env.models?.[0];
  if (!testModel) {
    writeNdjson(res, {
      step: 3,
      name: "模型对话自检",
      status: "failed",
      error: "尚未配置任何模型名称 (models 为空)",
      hint: "请在「模型列表」中至少添加一个模型名称（例如 qwen3.6-27b），或点击「自动拉取模型」后再测试。",
    });
    writeNdjson(res, { done: true, ok: false });
    res.end();
    return;
  }

  writeNdjson(res, {
    step: 3,
    name: "模型对话自检",
    status: "running",
    detail: `正在向 Pod ${podName} 发送测试对话（模型：${testModel}）...`,
  });

  const testEnv = { ...env, poolSize: 1, requestTimeoutMs: Math.min(env.requestTimeoutMs || 60_000, 60_000) };
  let transport = null;
  const step3Start = Date.now();
  try {
    transport = createTransport(envId || "test-env", testEnv, transportOptions);
    await transport.init();

    const resp = await transport.send({
      method: "POST",
      path: "/chat/completions",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        stream: false,
        model: testModel,
        max_tokens: 32,
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    const text = await resp.text();
    const latencyMs = Date.now() - step3Start;

    if (!resp.ok) {
      let errMsg = `HTTP ${resp.status}: ${text.slice(0, 240)}`;
      try {
        const parsed = JSON.parse(text);
        if (parsed?.error?.message) errMsg = `HTTP ${resp.status}: ${parsed.error.message}`;
      } catch {
        // raw text fallback
      }
      writeNdjson(res, {
        step: 3,
        name: "模型对话自检",
        status: "failed",
        latencyMs,
        error: errMsg,
        hint: `请核对模型名 "${testModel}"、socketPath (${env.socketPath})、apiPath (${env.apiPath}) 以及自定义 Headers 是否正确。`,
      });
      writeNdjson(res, { done: true, ok: false });
      res.end();
      return;
    }

    let replySnippet = "";
    try {
      const data = JSON.parse(text);
      const msg = data.choices?.[0]?.message?.content || data.choices?.[0]?.text || "";
      replySnippet = String(msg).replace(/\s+/g, " ").trim().slice(0, 80);
    } catch {
      replySnippet = text.slice(0, 80);
    }

    writeNdjson(res, {
      step: 3,
      name: "模型对话自检",
      status: "passed",
      latencyMs,
      detail:
        `模型 ${testModel} 对话成功（耗时 ${latencyMs}ms）` +
        (replySnippet ? ` · 回复摘要：「${replySnippet}」` : ""),
    });
    writeNdjson(res, { done: true, ok: true, pod: podName });
    res.end();
  } catch (err) {
    const latencyMs = Date.now() - step3Start;
    writeNdjson(res, {
      step: 3,
      name: "模型对话自检",
      status: "failed",
      latencyMs,
      error: err.message,
      hint: `请确认 Pod (${podName}) 内的 Unix Socket (${env.socketPath}) 与 API 路径 (${env.apiPath}/chat/completions) 可正常访问。`,
    });
    writeNdjson(res, { done: true, ok: false });
    res.end();
  } finally {
    if (transport) {
      await transport.dispose().catch(() => {});
    }
  }
}

/**
 * Query upstream GET /models through a short-lived transport so users can auto-populate models.
 */
async function handleDiscoverModels(envId, rawEnv, transportOptions = {}) {
  const env = normalizeEnvironment(rawEnv);
  const testEnv = { ...env, poolSize: 1, requestTimeoutMs: 30_000 };
  const transport = createTransport(envId || "discover-models", testEnv, transportOptions);
  try {
    await transport.init();
    const resp = await transport.send({
      method: "GET",
      path: "/models",
      headers: {},
    });
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`服务端返回 HTTP ${resp.status}: ${text.slice(0, 200)}`);
    }
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed?.data)
      ? parsed.data.map((m) => (typeof m === "string" ? m : m?.id)).filter(Boolean)
      : Array.isArray(parsed?.models)
        ? parsed.models.map((m) => (typeof m === "string" ? m : m?.id)).filter(Boolean)
        : [];
    return { models: Array.from(new Set(list)), pod: transport.pod };
  } finally {
    await transport.dispose().catch(() => {});
  }
}

/**
 * Render the complete embedded single-file HTML/CSS/JS Configuration UI.
 */
export function renderConfigPageHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Magpie Portal · 内网大模型接入控制台</title>
  <style>
    :root {
      --bg: #0b0f17;
      --bg-elev: #111827;
      --bg-card: #161f30;
      --bg-input: #0e1524;
      --bg-hover: #1e293b;
      --border: #263248;
      --border-strong: #374863;
      --text: #f1f5f9;
      --text-muted: #94a3b8;
      --text-dim: #64748b;
      --primary: #3b82f6;
      --primary-hover: #2563eb;
      --primary-soft: rgba(59, 130, 246, 0.14);
      --success: #22c55e;
      --success-soft: rgba(34, 197, 94, 0.14);
      --warning: #f59e0b;
      --warning-soft: rgba(245, 158, 11, 0.15);
      --danger: #ef4444;
      --danger-soft: rgba(239, 68, 68, 0.14);
      --code-bg: #090d16;
      --radius: 10px;
      --radius-sm: 7px;
      --shadow: 0 12px 32px rgba(0, 0, 0, 0.35);
      --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", Roboto, sans-serif;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }

    html[data-theme="light"] {
      --bg: #f4f6fa;
      --bg-elev: #ffffff;
      --bg-card: #ffffff;
      --bg-input: #f8fafc;
      --bg-hover: #eef2f7;
      --border: #dce3ee;
      --border-strong: #c2cde0;
      --text: #0f172a;
      --text-muted: #475569;
      --text-dim: #64748b;
      --primary: #2563eb;
      --primary-hover: #1d4ed8;
      --primary-soft: rgba(37, 99, 235, 0.10);
      --success: #16a34a;
      --success-soft: rgba(22, 163, 74, 0.12);
      --warning: #d97706;
      --warning-soft: rgba(217, 119, 6, 0.12);
      --danger: #dc2626;
      --danger-soft: rgba(220, 38, 38, 0.10);
      --code-bg: #f1f5f9;
      --shadow: 0 10px 28px rgba(15, 23, 42, 0.10);
    }

    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      background: var(--bg);
      color: var(--text);
      font-family: var(--font-sans);
      font-size: 14px;
      line-height: 1.5;
    }

    /* Layout */
    .app-shell {
      display: flex;
      flex-direction: column;
      height: 100vh;
      overflow: hidden;
    }

    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 20px;
      background: var(--bg-elev);
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
    }

    .brand-logo {
      width: 36px;
      height: 36px;
      border-radius: 9px;
      overflow: hidden;
      display: grid;
      place-items: center;
      flex-shrink: 0;
    }
    .brand-logo img, .brand-logo svg {
      width: 100%;
      height: 100%;
      display: block;
    }

    .brand-title {
      font-size: 15px;
      font-weight: 700;
      letter-spacing: -0.01em;
    }

    .brand-sub {
      font-size: 12px;
      color: var(--text-muted);
    }

    .topbar-right {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    .path-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 10px;
      border-radius: 999px;
      background: var(--bg-input);
      border: 1px solid var(--border);
      color: var(--text-muted);
      font-family: var(--font-mono);
      font-size: 11.5px;
      cursor: pointer;
      max-width: 300px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .path-pill:hover { border-color: var(--border-strong); color: var(--text); }

    .mode-badge {
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 600;
      background: var(--primary-soft);
      color: var(--primary);
    }

    .main-split {
      display: flex;
      flex: 1;
      min-height: 0;
      overflow: hidden;
    }

    /* Sidebar */
    .sidebar {
      width: 310px;
      flex-shrink: 0;
      background: var(--bg-elev);
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      min-height: 0;
    }

    .sidebar-actions {
      padding: 14px;
      border-bottom: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .sidebar-btn-row {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }

    .env-list {
      flex: 1;
      overflow-y: auto;
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .env-card {
      padding: 12px;
      border-radius: var(--radius);
      border: 1px solid var(--border);
      background: var(--bg-card);
      cursor: pointer;
      transition: border-color 0.15s, background 0.15s, transform 0.1s;
    }
    .env-card:hover { background: var(--bg-hover); border-color: var(--border-strong); }
    .env-card.active {
      border-color: var(--primary);
      background: var(--primary-soft);
      box-shadow: inset 0 0 0 1px var(--primary);
    }

    .env-card-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 6px;
    }

    .env-card-name-wrap {
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
    }

    .status-dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      flex-shrink: 0;
      background: var(--text-dim);
    }
    .status-dot.ok { background: var(--success); box-shadow: 0 0 8px rgba(34, 197, 94, 0.5); }
    .status-dot.fail { background: var(--danger); box-shadow: 0 0 8px rgba(239, 68, 68, 0.5); }
    .status-dot.testing { background: var(--warning); animation: pulse 1s infinite; }

    @keyframes pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(0.85); }
    }

    .env-card-name {
      font-weight: 600;
      font-size: 13.5px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .env-card-meta {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      font-size: 11.5px;
      color: var(--text-muted);
    }

    .badge {
      display: inline-flex;
      align-items: center;
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      background: var(--bg-input);
      border: 1px solid var(--border);
      color: var(--text-muted);
    }
    .badge.primary { background: var(--primary-soft); color: var(--primary); border-color: transparent; }
    .badge.warn { background: var(--warning-soft); color: var(--warning); border-color: transparent; }
    .badge.ok { background: var(--success-soft); color: var(--success); border-color: transparent; }
    .badge.danger { background: var(--danger-soft); color: var(--danger); border-color: transparent; }

    /* Toggle switch */
    .switch {
      position: relative;
      display: inline-block;
      width: 34px;
      height: 20px;
      flex-shrink: 0;
    }
    .switch input { opacity: 0; width: 0; height: 0; }
    .slider {
      position: absolute;
      inset: 0;
      cursor: pointer;
      background: var(--border-strong);
      border-radius: 999px;
      transition: 0.2s;
    }
    .slider::before {
      content: "";
      position: absolute;
      width: 14px;
      height: 14px;
      left: 3px;
      top: 3px;
      border-radius: 50%;
      background: #fff;
      transition: 0.2s;
    }
    .switch input:checked + .slider { background: var(--primary); }
    .switch input:checked + .slider::before { transform: translateX(14px); }

    .sidebar-footer {
      padding: 12px 14px;
      border-top: 1px solid var(--border);
      font-size: 12px;
      color: var(--text-muted);
      display: flex;
      justify-content: space-between;
      align-items: center;
    }

    /* Main Workspace */
    .workspace {
      flex: 1;
      display: flex;
      flex-direction: column;
      min-width: 0;
      min-height: 0;
    }

    .workspace-scroll {
      flex: 1;
      overflow-y: auto;
      padding: 20px 26px 28px;
    }

    .workspace-inner {
      max-width: 880px;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }

    /* Cards & Forms */
    .card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 18px;
    }

    .card-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 14px;
    }

    .card-title {
      font-size: 14.5px;
      font-weight: 700;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .card-sub {
      font-size: 12.5px;
      color: var(--text-muted);
      margin-top: 2px;
    }

    .grid-2 {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 14px;
    }

    .grid-3 {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 14px;
    }

    @media (max-width: 900px) {
      .main-split { flex-direction: column; }
      .sidebar { width: 100%; height: 220px; border-right: none; border-bottom: 1px solid var(--border); }
      .grid-2, .grid-3 { grid-template-columns: 1fr; }
    }

    .field {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }

    .field label {
      font-size: 12.5px;
      font-weight: 600;
      color: var(--text);
      display: flex;
      align-items: center;
      gap: 6px;
    }

    .req-star { color: var(--danger); }

    .field-help {
      font-size: 11.5px;
      color: var(--text-muted);
      line-height: 1.45;
    }

    input[type="text"],
    input[type="number"],
    select,
    textarea {
      width: 100%;
      padding: 8px 11px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--bg-input);
      color: var(--text);
      font-family: var(--font-sans);
      font-size: 13.5px;
      outline: none;
      transition: border-color 0.15s, box-shadow 0.15s;
    }

    input.mono, textarea.mono { font-family: var(--font-mono); font-size: 12.5px; }

    input:focus, select:focus, textarea:focus {
      border-color: var(--primary);
      box-shadow: 0 0 0 3px var(--primary-soft);
    }

    input.pending-field {
      border-color: var(--warning);
      box-shadow: 0 0 0 2px var(--warning-soft);
    }

    /* Buttons */
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 8px 14px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--bg-card);
      color: var(--text);
      font-family: var(--font-sans);
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s, border-color 0.15s, opacity 0.15s;
      white-space: nowrap;
    }
    .btn:hover:not(:disabled) { background: var(--bg-hover); border-color: var(--border-strong); }
    .btn:disabled { opacity: 0.55; cursor: not-allowed; }
    .btn-sm { padding: 5px 10px; font-size: 12px; }
    .btn-primary {
      background: var(--primary);
      border-color: var(--primary);
      color: #fff;
    }
    .btn-primary:hover:not(:disabled) { background: var(--primary-hover); border-color: var(--primary-hover); }
    .btn-success {
      background: var(--success);
      border-color: var(--success);
      color: #fff;
    }
    .btn-success:hover:not(:disabled) { filter: brightness(0.92); }
    .btn-danger {
      background: transparent;
      border-color: var(--danger);
      color: var(--danger);
    }
    .btn-danger:hover:not(:disabled) { background: var(--danger-soft); }
    .btn-ghost {
      background: transparent;
      border-color: transparent;
      color: var(--text-muted);
    }
    .btn-ghost:hover:not(:disabled) { background: var(--bg-hover); color: var(--text); }

    /* Callout Banners */
    .callout {
      padding: 12px 14px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      font-size: 13px;
      display: flex;
      gap: 10px;
      align-items: flex-start;
    }
    .callout.info { background: var(--primary-soft); border-color: rgba(59, 130, 246, 0.35); }
    .callout.warn { background: var(--warning-soft); border-color: rgba(245, 158, 11, 0.4); }
    .callout.success { background: var(--success-soft); border-color: rgba(34, 197, 94, 0.35); }
    .callout.danger { background: var(--danger-soft); border-color: rgba(239, 68, 68, 0.35); }

    /* Code block with copy button */
    .code-box {
      position: relative;
      background: var(--code-bg);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 10px 76px 10px 12px;
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--text);
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-all;
    }
    .code-box .copy-btn {
      position: absolute;
      top: 6px;
      right: 6px;
    }

    /* Models Tag Editor */
    .tag-list {
      display: flex;
      flex-wrap: wrap;
      gap: 7px;
      margin-bottom: 10px;
    }
    .tag-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      background: var(--primary-soft);
      color: var(--primary);
      font-family: var(--font-mono);
      font-size: 12px;
      font-weight: 600;
    }
    .tag-chip button {
      border: none;
      background: none;
      color: inherit;
      cursor: pointer;
      padding: 0 2px;
      font-size: 14px;
      line-height: 1;
      opacity: 0.75;
    }
    .tag-chip button:hover { opacity: 1; }

    .inline-input-row {
      display: flex;
      gap: 8px;
    }

    /* Collapsible details */
    details.advanced-box {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 0;
    }
    details.advanced-box > summary {
      padding: 14px 18px;
      cursor: pointer;
      font-weight: 700;
      font-size: 14px;
      list-style: none;
      display: flex;
      align-items: center;
      justify-content: space-between;
      user-select: none;
    }
    details.advanced-box > summary::-webkit-details-marker { display: none; }
    details.advanced-box[open] > summary { border-bottom: 1px solid var(--border); }
    .advanced-body {
      padding: 16px 18px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }

    details.hint-box {
      margin-top: 10px;
      border: 1px dashed var(--border-strong);
      border-radius: var(--radius-sm);
      background: var(--bg-input);
    }
    details.hint-box > summary {
      padding: 8px 12px;
      cursor: pointer;
      font-size: 12.5px;
      color: var(--primary);
      font-weight: 600;
    }
    .hint-body {
      padding: 0 12px 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      font-size: 12.5px;
      color: var(--text-muted);
    }

    /* Headers editor */
    .header-row {
      display: grid;
      grid-template-columns: 1fr 1.3fr auto;
      gap: 8px;
      margin-bottom: 8px;
    }

    /* 3-Step Connectivity Test Panel */
    .step-list {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .step-item {
      display: flex;
      align-items: flex-start;
      gap: 12px;
      padding: 11px 14px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--bg-input);
    }
    .step-item.passed { border-color: rgba(34, 197, 94, 0.45); background: var(--success-soft); }
    .step-item.failed { border-color: rgba(239, 68, 68, 0.45); background: var(--danger-soft); }
    .step-item.running { border-color: rgba(245, 158, 11, 0.45); background: var(--warning-soft); }
    .step-icon {
      width: 24px;
      height: 24px;
      border-radius: 50%;
      display: grid;
      place-items: center;
      font-size: 13px;
      font-weight: 700;
      flex-shrink: 0;
      background: var(--bg-card);
      border: 1px solid var(--border);
    }
    .step-title { font-weight: 700; font-size: 13.5px; }
    .step-detail { font-size: 12.5px; color: var(--text-muted); margin-top: 2px; }
    .step-hint { font-size: 12px; color: var(--text); margin-top: 6px; padding: 7px 10px; border-radius: 6px; background: var(--bg-card); border: 1px solid var(--border); }

    /* Sticky Bottom Action Bar */
    .action-bar {
      flex-shrink: 0;
      background: var(--bg-elev);
      border-top: 1px solid var(--border);
      padding: 12px 26px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .action-group {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    /* Welcome / Empty State Guide */
    .welcome-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 12px;
      margin-top: 14px;
    }
    @media (max-width: 760px) { .welcome-grid { grid-template-columns: 1fr; } }
    .guide-step-card {
      padding: 14px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--bg-input);
    }
    .guide-step-num {
      display: inline-grid;
      place-items: center;
      width: 22px;
      height: 22px;
      border-radius: 50%;
      background: var(--primary);
      color: #fff;
      font-size: 12px;
      font-weight: 700;
      margin-right: 7px;
    }

    /* Modals */
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(2, 6, 23, 0.68);
      display: none;
      align-items: center;
      justify-content: center;
      z-index: 100;
      padding: 20px;
    }
    .modal-backdrop.open { display: flex; }
    .modal {
      width: 100%;
      max-width: 720px;
      max-height: 88vh;
      background: var(--bg-elev);
      border: 1px solid var(--border-strong);
      border-radius: 12px;
      box-shadow: var(--shadow);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .modal-lg { max-width: 860px; }
    .modal-header {
      padding: 14px 18px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .modal-title { font-size: 15px; font-weight: 700; }
    .modal-body {
      padding: 18px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .modal-footer {
      padding: 12px 18px;
      border-top: 1px solid var(--border);
      display: flex;
      justify-content: flex-end;
      gap: 8px;
    }

    .dropzone {
      border: 2px dashed var(--border-strong);
      border-radius: var(--radius);
      padding: 20px;
      text-align: center;
      background: var(--bg-input);
      cursor: pointer;
      transition: border-color 0.15s, background 0.15s;
    }
    .dropzone.dragover {
      border-color: var(--primary);
      background: var(--primary-soft);
    }

    .tabs {
      display: flex;
      gap: 6px;
      border-bottom: 1px solid var(--border);
      padding-bottom: 10px;
      flex-wrap: wrap;
    }
    .tab-btn {
      padding: 6px 12px;
      border-radius: 7px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--text-muted);
      font-weight: 600;
      font-size: 13px;
      cursor: pointer;
    }
    .tab-btn.active {
      background: var(--primary-soft);
      color: var(--primary);
      border-color: rgba(59, 130, 246, 0.35);
    }

    table.guide-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12.5px;
    }
    table.guide-table th, table.guide-table td {
      text-align: left;
      padding: 8px 10px;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }
    table.guide-table th { color: var(--text-muted); font-weight: 600; }

    /* Toast */
    .toast-wrap {
      position: fixed;
      top: 18px;
      right: 18px;
      z-index: 200;
      display: flex;
      flex-direction: column;
      gap: 8px;
      pointer-events: none;
    }
    .toast {
      pointer-events: auto;
      padding: 10px 14px;
      border-radius: 8px;
      background: var(--bg-card);
      border: 1px solid var(--border-strong);
      box-shadow: var(--shadow);
      font-size: 13px;
      font-weight: 500;
      max-width: 380px;
    }
    .toast.success { border-color: var(--success); }
    .toast.error { border-color: var(--danger); }
    .toast.warn { border-color: var(--warning); }

    .hidden { display: none !important; }
  </style>
</head>
<body>
  <div class="app-shell">
    <!-- Top Bar -->
    <header class="topbar">
      <div class="brand">
        <div class="brand-logo"><img src="/icon.svg" alt="Magpie Portal" /></div>
        <div>
          <div class="brand-title">Magpie Portal</div>
          <div class="brand-sub">内网大模型可视化接入与多环境管理控制台</div>
        </div>
      </div>
      <div class="topbar-right">
        <span id="modeBadge" class="mode-badge">加载中...</span>
        <button id="configPathPill" class="path-pill" title="点击复制配置文件路径">~/.config/magpie/portal.json</button>
        <button id="openSshHelperBtn" class="btn btn-sm">🔑 SSH 免密助手</button>
        <button id="openGuideBtn" class="btn btn-sm btn-primary">📖 完整配置指引</button>
        <button id="themeToggleBtn" class="btn btn-sm" title="切换深色/浅色主题">🌙</button>
      </div>
    </header>

    <!-- Main Split Layout -->
    <div class="main-split">
      <!-- Left Sidebar -->
      <aside class="sidebar">
        <div class="sidebar-actions">
          <button id="addEnvBtn" class="btn btn-primary" style="width:100%">+ 新增环境</button>
          <div class="sidebar-btn-row">
            <button id="openImportBtn" class="btn btn-sm">📥 导入配置</button>
            <button id="exportAllBtn" class="btn btn-sm">📤 导出全部</button>
          </div>
        </div>
        <div id="envList" class="env-list"></div>
        <div class="sidebar-footer">
          <span id="envStatsText">0 个环境</span>
          <span id="dirtyIndicator" class="badge warn hidden">有未保存修改</span>
        </div>
      </aside>

      <!-- Right Workspace -->
      <main class="workspace">
        <div class="workspace-scroll">
          <div class="workspace-inner">
            <!-- Empty State / Onboarding Guide -->
            <section id="emptyStateView" class="card hidden">
              <div class="card-header">
                <div>
                  <div class="card-title">👋 欢迎使用 Magpie Portal — 4 步接入公司内网大模型</div>
                  <div class="card-sub">首次使用只需按以下 4 步完成配置，无需手动运行隧道脚本，后续在 Magpie 中即可直接对话。</div>
                </div>
              </div>
              <div class="welcome-grid">
                <div class="guide-step-card">
                  <div><span class="guide-step-num">1</span><strong>准备内网环境参数</strong></div>
                  <p class="field-help" style="margin:8px 0 0">准备好可运行 <code>kubectl</code> 的宿主机/跳板机 SSH 地址（如 <code>root@10.176.225.12</code>），以及目标 Pod 的命名空间、标签选择器和 Unix Socket 路径。</p>
                </div>
                <div class="guide-step-card">
                  <div><span class="guide-step-num">2</span><strong>配置 SSH 免密登录</strong></div>
                  <p class="field-help" style="margin:8px 0 0">插件在后台以非交互方式维护 SSH 连接池，必须先完成免密公钥配置。点击「测试连接」或顶部「SSH 免密助手」即可一键生成公钥并获取安装命令。</p>
                </div>
                <div class="guide-step-card">
                  <div><span class="guide-step-num">3</span><strong>新建或一键导入配置</strong></div>
                  <p class="field-help" style="margin:8px 0 0">如果你之前用过 <code>tunnel.mjs</code>，可直接点击左侧「导入配置」粘贴旧版 <code>remote-config.json</code>，系统会自动转换为新版结构并提示待补填项。</p>
                </div>
                <div class="guide-step-card">
                  <div><span class="guide-step-num">4</span><strong>连通性自检并保存</strong></div>
                  <p class="field-help" style="margin:8px 0 0">点击「测试连接」依次验证 SSH → K8s Pod → 模型对话，全部变绿后点击「保存并完成」，回到 Magpie 即可看到新模型！</p>
                </div>
              </div>
              <div style="display:flex; gap:10px; margin-top:16px; flex-wrap:wrap">
                <button id="welcomeAddBtn" class="btn btn-primary">+ 创建第一个内网环境</button>
                <button id="welcomeImportBtn" class="btn">📥 导入旧版 remote-config.json / 团队配置</button>
                <button id="welcomeGuideBtn" class="btn">📖 查看详细查找命令与排错手册</button>
              </div>
            </section>

            <!-- Editor View -->
            <div id="editorView" class="hidden" style="display:flex; flex-direction:column; gap:16px">
              <!-- Live Magpie Model Preview & Pending Fields Callout -->
              <div id="pendingBanner" class="callout warn hidden">
                <div>⚠️</div>
                <div>
                  <strong>该环境有待补填字段：</strong><span id="pendingFieldsText"></span>
                  <div class="field-help" style="margin-top:3px">已使用黄色边框为您标出，补填完成后建议点击底部「测试连接」验证。</div>
                </div>
              </div>

              <div class="callout info">
                <div>🧭</div>
                <div style="flex:1; min-width:0">
                  <div><strong>在 Magpie 中的模型调用名预览：</strong><span id="modelPreviewText" style="font-family:var(--font-mono); font-size:12.5px"></span></div>
                  <div class="field-help" style="margin-top:3px">
                    多环境时统一使用 <code>&lt;环境ID&gt;/&lt;模型名&gt;</code>；当仅启用 1 个环境时，Magpie 同时兼容不带前缀的 <code>&lt;模型名&gt;</code> 直接调用。
                  </div>
                </div>
              </div>

              <!-- SSH Keyless Guide Card (auto-opens when SSH auth fails or user opens helper) -->
              <section id="sshGuideCard" class="card hidden" style="border-color: var(--warning)">
                <div class="card-header">
                  <div>
                    <div class="card-title">🔑 首次 SSH 免密登录引导</div>
                    <div class="card-sub">Magpie Portal 在后台静默建立 SSH 会话池（BatchMode=yes），无法弹窗输密码，请先将本机公钥安装到远端主机（只需配置一次）。</div>
                  </div>
                  <button id="closeSshGuideBtn" class="btn btn-sm btn-ghost">收起</button>
                </div>

                <div style="display:flex; flex-direction:column; gap:12px">
                  <div>
                    <div style="font-weight:600; font-size:13px; margin-bottom:6px">第 1 步：确认本机 SSH 公钥（<span id="sshPubPathText" style="font-family:var(--font-mono); font-size:12px">~/.ssh/id_ed25519.pub</span>）</div>
                    <div class="code-box">
                      <span id="sshPubKeyText">正在读取或生成密钥...</span>
                      <button class="btn btn-sm copy-btn" data-copy-target="sshPubKeyText">复制</button>
                    </div>
                  </div>

                  <div>
                    <div style="font-weight:600; font-size:13px; margin-bottom:6px">第 2 步：任选一种方式安装公钥到远端主机</div>
                    <div class="field-help" style="margin-bottom:6px"><strong>方式 A（推荐）：在本机终端执行下方命令</strong>（仅此次需要输入一次远端密码）：</div>
                    <div class="code-box">
                      <span id="sshLocalCmdText"></span>
                      <button class="btn btn-sm copy-btn" data-copy-target="sshLocalCmdText">复制</button>
                    </div>
                    <div class="field-help" style="margin:8px 0 6px"><strong>方式 B：如果你已经 SSH 登录在远端服务器内</strong>，直接在远端终端粘贴执行：</div>
                    <div class="code-box">
                      <span id="sshRemoteCmdText"></span>
                      <button class="btn btn-sm copy-btn" data-copy-target="sshRemoteCmdText">复制</button>
                    </div>
                  </div>

                  <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; padding-top:4px">
                    <span id="sshReprobeStatus" class="field-help">执行完成后点击右侧按钮验证免密是否已通。</span>
                    <button id="reprobeSshBtn" class="btn btn-primary btn-sm">🔄 我已执行，重新检测免密</button>
                  </div>
                </div>
              </section>

              <!-- 3-Step Connectivity Test Result Panel -->
              <section id="testResultCard" class="card hidden">
                <div class="card-header">
                  <div>
                    <div class="card-title">🧪 分步连通性测试</div>
                    <div class="card-sub">依次验证 SSH 链路、K8s Pod 实例发现与模型实际对话响应</div>
                  </div>
                  <button id="closeTestCardBtn" class="btn btn-sm btn-ghost">关闭</button>
                </div>
                <div class="step-list">
                  <div id="testStep1" class="step-item">
                    <div class="step-icon" id="testStep1Icon">1</div>
                    <div style="flex:1">
                      <div class="step-title">1. SSH 连通与免密校验</div>
                      <div class="step-detail" id="testStep1Detail">等待执行...</div>
                      <div class="step-hint hidden" id="testStep1Hint"></div>
                    </div>
                  </div>
                  <div id="testStep2" class="step-item">
                    <div class="step-icon" id="testStep2Icon">2</div>
                    <div style="flex:1">
                      <div class="step-title">2. K8s Pod 实例发现</div>
                      <div class="step-detail" id="testStep2Detail">等待执行...</div>
                      <div class="step-hint hidden" id="testStep2Hint"></div>
                    </div>
                  </div>
                  <div id="testStep3" class="step-item">
                    <div class="step-icon" id="testStep3Icon">3</div>
                    <div style="flex:1">
                      <div class="step-title">3. 模型对话自检</div>
                      <div class="step-detail" id="testStep3Detail">等待执行...</div>
                      <div class="step-hint hidden" id="testStep3Hint"></div>
                    </div>
                  </div>
                </div>
              </section>

              <!-- Section 1: Basic Info -->
              <section class="card">
                <div class="card-header">
                  <div>
                    <div class="card-title">1. 基础信息</div>
                    <div class="card-sub">为当前内网集群命名（如 nce-dev、prod-gpu），用于区分不同环境的同名模型</div>
                  </div>
                  <label style="display:flex; align-items:center; gap:8px; font-size:13px; cursor:pointer">
                    <input type="checkbox" id="fieldIsDefault" /> 设为默认环境
                  </label>
                </div>
                <div class="grid-2">
                  <div class="field">
                    <label for="fieldEnvId">环境 ID <span class="req-star">*</span></label>
                    <input type="text" id="fieldEnvId" class="mono" placeholder="例如：nce-dev" />
                    <div class="field-help">仅支持字母、数字、<code>-</code>、<code>_</code>、<code>.</code>，将作为模型前缀。</div>
                  </div>
                  <div class="field">
                    <label for="fieldType">传输方式 (Transport Type)</label>
                    <select id="fieldType"></select>
                    <div class="field-help">V1.0 内置 K8s Unix Socket，架构支持按需扩展更多传输插件。</div>
                  </div>
                </div>
              </section>

              <!-- Section 2: Connection Config -->
              <section class="card">
                <div class="card-header">
                  <div>
                    <div class="card-title">2. SSH 与 Kubernetes 连接配置</div>
                    <div class="card-sub">插件将通过 SSH 登录到能执行 <code>kubectl</code> 的节点，并在目标 Pod 内访问模型的 Unix Socket</div>
                  </div>
                  <button id="quickProbeSshBtn" class="btn btn-sm">🔍 检测 SSH 免密</button>
                </div>

                <div class="grid-2">
                  <div class="field">
                    <label for="fieldSshHost">SSH 主机地址 <span class="req-star">*</span></label>
                    <input type="text" id="fieldSshHost" class="mono" placeholder="例如：root@10.176.225.12" />
                    <div class="field-help">格式为 <code>用户名@IP或主机名</code>，需能直接运行 <code>kubectl</code>。</div>
                  </div>
                  <div class="field">
                    <label for="fieldSshPort">SSH 端口</label>
                    <input type="number" id="fieldSshPort" min="1" max="65535" placeholder="22" />
                    <div class="field-help">默认为 22，非默认端口会自动附加 <code>-p</code> 参数。</div>
                  </div>
                  <div class="field">
                    <label for="fieldK8sNamespace">K8s 命名空间 (namespace) <span class="req-star">*</span></label>
                    <input type="text" id="fieldK8sNamespace" class="mono" placeholder="例如：llm" />
                    <div class="field-help">模型 sidecar Pod 所在的 Kubernetes Namespace。</div>
                  </div>
                  <div class="field">
                    <label for="fieldK8sSelector">Pod 标签选择器 (podSelector) <span class="req-star">*</span></label>
                    <input type="text" id="fieldK8sSelector" class="mono" placeholder="例如：app=sidecar" />
                    <div class="field-help">用于自动发现 Running Pod，Pod 重启漂移后会自动重新发现自愈。</div>
                  </div>
                  <div class="field">
                    <label for="fieldSocketPath">Unix Socket 路径 (socketPath) <span class="req-star">*</span></label>
                    <input type="text" id="fieldSocketPath" class="mono" placeholder="/var/run/llm.sock" />
                    <div class="field-help">Pod 容器内大模型服务监听的 Unix Domain Socket 文件路径。</div>
                  </div>
                  <div class="field">
                    <label for="fieldApiPath">OpenAI API 路径前缀 (apiPath)</label>
                    <input type="text" id="fieldApiPath" class="mono" placeholder="/v1" />
                    <div class="field-help">通常为 <code>/v1</code>（最终请求 <code>/v1/chat/completions</code>）。</div>
                  </div>
                </div>

                <details class="hint-box">
                  <summary>❓ 不知道 Namespace、Pod Selector 或 Socket 路径怎么填？点击展开一键查找命令</summary>
                  <div class="hint-body">
                    <div>登录到 SSH 主机后，依次执行以下命令即可查到准确参数：</div>
                    <div class="code-box">
                      <span id="hintCmd1">kubectl get ns &amp;&amp; kubectl get pods -A --show-labels | grep -iE "llm|sidecar|vllm|model"</span>
                      <button class="btn btn-sm copy-btn" data-copy-target="hintCmd1">复制</button>
                    </div>
                    <div>找到目标 Namespace 和 Pod 名后，检查容器内的 <code>.sock</code> 文件：</div>
                    <div class="code-box">
                      <span id="hintCmd2">kubectl exec -n &lt;namespace&gt; &lt;pod名称&gt; -- ls -la /var/run</span>
                      <button class="btn btn-sm copy-btn" data-copy-target="hintCmd2">复制</button>
                    </div>
                  </div>
                </details>
              </section>

              <!-- Section 3: Models -->
              <section class="card">
                <div class="card-header">
                  <div>
                    <div class="card-title">3. 模型列表 <span class="req-star">*</span></div>
                    <div class="card-sub">填写服务端真实模型 ID（与调用 <code>/chat/completions</code> 时的 <code>model</code> 字段一致）</div>
                  </div>
                  <button id="discoverModelsBtn" class="btn btn-sm">✨ 从服务端自动探测模型</button>
                </div>

                <div id="modelTagList" class="tag-list"></div>
                <div class="inline-input-row">
                  <input type="text" id="newModelInput" class="mono" placeholder="输入模型名后按回车添加（支持逗号分隔批量输入，如 qwen3.6-27b, deepseek-r1）" />
                  <button id="addModelBtn" class="btn">添加</button>
                </div>
                <div class="field-help" style="margin-top:6px">
                  提示：如果服务端实现了 <code>GET /models</code>，可直接点击右上角「从服务端自动探测模型」一键填入。
                </div>
              </section>

              <!-- Section 4: Advanced Options (Collapsed by default) -->
              <details class="advanced-box" id="advancedDetails">
                <summary>
                  <span>⚙️ 4. 高级选项（跳板机、私钥路径、指定容器、连接池与自定义 Headers）</span>
                  <span class="badge">默认折叠</span>
                </summary>
                <div class="advanced-body">
                  <div class="grid-2">
                    <div class="field">
                      <label for="fieldIdentityFile">SSH 私钥文件路径 (ssh.identityFile)</label>
                      <input type="text" id="fieldIdentityFile" class="mono" placeholder="留空则使用系统默认 ~/.ssh/id_ed25519" />
                      <div class="field-help">对应 <code>ssh -i &lt;file&gt;</code>。导出配置时将自动脱敏清空。</div>
                    </div>
                    <div class="field">
                      <label for="fieldSshJump">跳板机 / ProxyJump (ssh.jump)</label>
                      <input type="text" id="fieldSshJump" class="mono" placeholder="例如：user@bastion.corp.com:22" />
                      <div class="field-help">对应 <code>ssh -J &lt;jump&gt;</code>，适用于无法直连目标节点的双跳网络。</div>
                    </div>
                    <div class="field">
                      <label for="fieldK8sContainer">指定容器名 (k8s.container)</label>
                      <input type="text" id="fieldK8sContainer" class="mono" placeholder="多容器 Pod 时填写，例如 sidecar" />
                      <div class="field-help">对应 <code>kubectl exec -c &lt;container&gt;</code>，单容器 Pod 留空即可。</div>
                    </div>
                    <div class="field">
                      <label for="fieldKubeconfig">远端 Kubeconfig 路径 (k8s.kubeconfig)</label>
                      <input type="text" id="fieldKubeconfig" class="mono" placeholder="留空则使用远端默认 ~/.kube/config" />
                      <div class="field-help">对应 <code>kubectl --kubeconfig &lt;path&gt;</code>。</div>
                    </div>
                  </div>

                  <div class="grid-3">
                    <div class="field">
                      <label for="fieldPoolSize">SSH 会话池并发数 (poolSize)</label>
                      <input type="number" id="fieldPoolSize" min="1" max="32" />
                      <div class="field-help">推荐 2~4，支持多会话并发请求。</div>
                    </div>
                    <div class="field">
                      <label for="fieldReqTimeout">单次请求超时 (ms)</label>
                      <input type="number" id="fieldReqTimeout" min="1000" step="1000" />
                      <div class="field-help">默认 600000ms（10 分钟，适合长思考模型）。</div>
                    </div>
                    <div class="field">
                      <label for="fieldIdleTimeout">全局空闲回收超时 (ms)</label>
                      <input type="number" id="fieldIdleTimeout" min="1000" step="1000" />
                      <div class="field-help">无请求超过该时长后自动释放 SSH 进程。</div>
                    </div>
                  </div>

                  <div>
                    <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:8px">
                      <div>
                        <strong style="font-size:13px">自定义 HTTP 请求头 (headers)</strong>
                        <div class="field-help">将自动以 <code>-H</code> 传给 Pod 内 <code>curl</code>；包含 <code>authorization / token / key</code> 的字段在脱敏导出时会自动移除。</div>
                      </div>
                      <button id="addHeaderBtn" class="btn btn-sm">+ 添加 Header</button>
                    </div>
                    <div id="headersContainer"></div>
                  </div>
                </div>
              </details>
            </div>
          </div>
        </div>

        <!-- Bottom Action Bar -->
        <footer class="action-bar">
          <div class="action-group">
            <button id="testConnBtn" class="btn" disabled>🧪 测试连接</button>
            <button id="exportEnvBtn" class="btn" disabled>📤 导出</button>
            <button id="deleteEnvBtn" class="btn btn-danger" disabled>🗑️ 删除</button>
          </div>
          <div class="action-group">
            <button id="saveBtn" class="btn">💾 保存</button>
            <button id="saveAndFinishBtn" class="btn btn-primary">✅ 保存并完成</button>
          </div>
        </footer>
      </main>
    </div>
  </div>

  <!-- Import Modal -->
  <div id="importModal" class="modal-backdrop">
    <div class="modal">
      <div class="modal-header">
        <div class="modal-title">📥 一键导入配置（支持新版 portal.json 与旧版 remote-config.json）</div>
        <button class="btn btn-sm btn-ghost" data-close-modal="importModal">✕</button>
      </div>
      <div class="modal-body">
        <div id="importDropzone" class="dropzone">
          <div style="font-size:22px; margin-bottom:6px">📄</div>
          <div><strong>拖拽 .json 配置文件到此处</strong>，或点击选择本地文件</div>
          <div class="field-help" style="margin-top:4px">自动识别标准 <code>portal.json / bridge.json</code> 与旧版 <code>remote-config.json</code></div>
        </div>
        <input type="file" id="importFileInput" accept=".json,application/json" class="hidden" />

        <div class="field">
          <div style="display:flex; justify-content:space-between; align-items:center">
            <label for="importTextarea">或者直接粘贴 JSON 配置内容</label>
            <div style="display:flex; gap:6px">
              <button id="fillLegacyExampleBtn" class="btn btn-sm btn-ghost">填入旧版示例</button>
              <button id="fillModernExampleBtn" class="btn btn-sm btn-ghost">填入标准示例</button>
            </div>
          </div>
          <textarea id="importTextarea" class="mono" rows="7" placeholder='粘贴 JSON，例如 {"k8sNamespace":"llm","k8sPodSelector":"app=sidecar","socketPath":"/var/run/llm.sock"}'></textarea>
        </div>

        <div id="importPreviewBox" class="card hidden" style="padding:12px">
          <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:8px">
            <strong>解析预览</strong>
            <span id="importFormatBadge" class="badge primary"></span>
          </div>
          <div id="importPreviewItems" style="display:flex; flex-direction:column; gap:6px; font-size:12.5px"></div>
          <div id="importConflictBox" class="callout warn hidden" style="margin-top:10px">
            <div>⚠️</div>
            <div style="flex:1">
              <strong>检测到同名环境冲突：</strong><span id="importConflictNames"></span>
              <div style="display:flex; gap:16px; margin-top:8px">
                <label style="display:flex; align-items:center; gap:5px; cursor:pointer">
                  <input type="radio" name="conflictStrategy" value="overwrite" checked /> 覆盖现有环境
                </label>
                <label style="display:flex; align-items:center; gap:5px; cursor:pointer">
                  <input type="radio" name="conflictStrategy" value="keep-both" /> 保留两者（自动加 <code>-2</code> 后缀）
                </label>
              </div>
            </div>
          </div>
        </div>
        <div id="importErrorBox" class="callout danger hidden"></div>
      </div>
      <div class="modal-footer">
        <button class="btn" data-close-modal="importModal">取消</button>
        <button id="confirmImportBtn" class="btn btn-primary" disabled>确认导入</button>
      </div>
    </div>
  </div>

  <!-- Export Modal -->
  <div id="exportModal" class="modal-backdrop">
    <div class="modal">
      <div class="modal-header">
        <div class="modal-title" id="exportModalTitle">📤 导出配置</div>
        <button class="btn btn-sm btn-ghost" data-close-modal="exportModal">✕</button>
      </div>
      <div class="modal-body">
        <label style="display:flex; align-items:center; gap:8px; cursor:pointer; font-weight:600">
          <input type="checkbox" id="exportSanitizeCheck" checked />
          启用安全脱敏（默认推荐：自动清空 <code>ssh.identityFile</code> 并剔除含 authorization / token / key 的敏感 Header）
        </label>
        <div id="exportSanitizeInfo" class="callout success hidden"></div>
        <textarea id="exportPreviewTextarea" class="mono" rows="12" readonly></textarea>
      </div>
      <div class="modal-footer">
        <button class="btn" data-close-modal="exportModal">关闭</button>
        <button id="copyExportBtn" class="btn">📋 复制 JSON</button>
        <button id="downloadExportBtn" class="btn btn-primary">⬇️ 下载 .json 文件</button>
      </div>
    </div>
  </div>

  <!-- Complete User Guide Modal -->
  <div id="guideModal" class="modal-backdrop">
    <div class="modal modal-lg">
      <div class="modal-header">
        <div class="modal-title">📖 Magpie Portal 完整配置与使用指引</div>
        <button class="btn btn-sm btn-ghost" data-close-modal="guideModal">✕</button>
      </div>
      <div class="modal-body">
        <div class="tabs">
          <button class="tab-btn active" data-guide-tab="quickstart">1. 快速上手 (4步)</button>
          <button class="tab-btn" data-guide-tab="commands">2. 参数查找命令</button>
          <button class="tab-btn" data-guide-tab="magpie">3. 在 Magpie 中启用</button>
          <button class="tab-btn" data-guide-tab="troubleshoot">4. 常见故障排查</button>
        </div>

        <div id="guideTab-quickstart" class="guide-tab-pane" style="display:flex; flex-direction:column; gap:12px">
          <div class="callout info">
            <div>💡</div>
            <div><strong>原理简述：</strong>Magpie Portal 在本地通过持久 SSH 会话池连接公司跳板机/控制机，自动发现 K8s 运行中的模型 Pod，并将 OpenAI 兼容请求通过 <code>kubectl exec + curl --unix-socket</code> 流式转发到内网大模型，无需暴露公网端口。</div>
          </div>
          <div class="guide-step-card">
            <div><span class="guide-step-num">1</span><strong>新增环境或导入同事分享的配置</strong></div>
            <div class="field-help" style="margin-top:6px">点击左侧「+ 新增环境」，或点击「导入配置」直接拖入/粘贴旧版 <code>remote-config.json</code> 或团队分享的脱敏配置文件。</div>
          </div>
          <div class="guide-step-card">
            <div><span class="guide-step-num">2</span><strong>填写 SSH、K8s 与模型信息</strong></div>
            <div class="field-help" style="margin-top:6px">必填项包括：<strong>SSH 主机地址</strong>（如 <code>root@10.176.225.12</code>）、<strong>K8s Namespace</strong>（如 <code>llm</code>）、<strong>Pod 标签选择器</strong>（如 <code>app=sidecar</code>）、<strong>Unix Socket 路径</strong>（如 <code>/var/run/llm.sock</code>）以及至少一个<strong>模型名</strong>。</div>
          </div>
          <div class="guide-step-card">
            <div><span class="guide-step-num">3</span><strong>完成 SSH 免密并点击「测试连接」</strong></div>
            <div class="field-help" style="margin-top:6px">点击「测试连接」会自动按顺序检测：① SSH 免密连通 → ② K8s Pod 发现 → ③ 模型真实对话自检。如果第 1 步提示免密未通，页面会自动弹出「SSH 免密引导卡片」，复制一条命令到终端执行即可。</div>
          </div>
          <div class="guide-step-card">
            <div><span class="guide-step-num">4</span><strong>点击「保存并完成」回到 Magpie 选用模型</strong></div>
            <div class="field-help" style="margin-top:6px">保存后配置会写入本地 <code>~/.config/magpie/portal.json</code>（支持热加载，后续改配置无需重启 Magpie）。在 Magpie 模型选择器中选择 <code>&lt;环境ID&gt;/&lt;模型名&gt;</code> 即可开始对话！</div>
          </div>
        </div>

        <div id="guideTab-commands" class="guide-tab-pane hidden" style="display:flex; flex-direction:column; gap:12px">
          <div class="field-help">不确定 K8s 参数该怎么填？先 SSH 登录到目标节点，执行下方命令即可快速获取：</div>
          <div>
            <strong>① 查看所有命名空间与模型相关 Pod（获取 namespace 与 podSelector）</strong>
            <div class="code-box" style="margin-top:5px">
              <span id="gCmd1">kubectl get pods -A --show-labels</span>
              <button class="btn btn-sm copy-btn" data-copy-target="gCmd1">复制</button>
            </div>
          </div>
          <div>
            <strong>② 验证你的 namespace + podSelector 是否能精准命中 Running Pod</strong>
            <div class="code-box" style="margin-top:5px">
              <span id="gCmd2">kubectl get pods -n llm -l app=sidecar --field-selector=status.phase=Running -o jsonpath='{.items[0].metadata.name}'</span>
              <button class="btn btn-sm copy-btn" data-copy-target="gCmd2">复制</button>
            </div>
          </div>
          <div>
            <strong>③ 查看 Pod 内的 Unix Socket 文件路径与可用模型列表</strong>
            <div class="code-box" style="margin-top:5px">
              <span id="gCmd3">kubectl exec -n llm &lt;pod名称&gt; -- sh -c "ls -la /var/run &amp;&amp; curl -s --unix-socket /var/run/llm.sock http://localhost/v1/models"</span>
              <button class="btn btn-sm copy-btn" data-copy-target="gCmd3">复制</button>
            </div>
          </div>
          <div>
            <strong>④ 多容器 Pod 查看容器名（填入高级选项 k8s.container）</strong>
            <div class="code-box" style="margin-top:5px">
              <span id="gCmd4">kubectl get pod &lt;pod名称&gt; -n llm -o jsonpath='{.spec.containers[*].name}'</span>
              <button class="btn btn-sm copy-btn" data-copy-target="gCmd4">复制</button>
            </div>
          </div>
        </div>

        <div id="guideTab-magpie" class="guide-tab-pane hidden" style="display:flex; flex-direction:column; gap:12px">
          <div class="field-help">在 Magpie / OpenCode 的配置文件（如 <code>opencode.json</code> 或 <code>~/.config/opencode/opencode.json</code>）中引入本插件：</div>
          <div class="code-box">
            <span id="gMagpieCfg">{
  "plugin": ["magpie-portal"]
}</span>
            <button class="btn btn-sm copy-btn" data-copy-target="gMagpieCfg">复制</button>
          </div>
          <div class="field-help"><strong>本地源码开发挂载方式</strong>（指向本仓库目录路径即可，无需构建）：</div>
          <div class="code-box">
            <span id="gMagpieLocal">{
  "plugin": ["file:///path/to/magpie-portal/index.mjs"]
}</span>
            <button class="btn btn-sm copy-btn" data-copy-target="gMagpieLocal">复制</button>
          </div>
          <div class="callout success">
            <div>✨</div>
            <div>安装完成后，在 Magpie 中运行 <code>/connect</code>（或在设置中点击连接 <strong>Magpie Portal</strong>），即可随时重新唤起本可视化配置页进行增删改查。</div>
          </div>
        </div>

        <div id="guideTab-troubleshoot" class="guide-tab-pane hidden">
          <table class="guide-table">
            <thead>
              <tr><th style="width:28%">常见现象 / 报错</th><th>可能原因与解决建议</th></tr>
            </thead>
            <tbody>
              <tr>
                <td><strong>SSH 免密认证未通过</strong></td>
                <td>点击顶部「SSH 免密助手」生成并安装公钥；同时确认远端 <code>chmod 700 ~/.ssh</code>、<code>chmod 600 ~/.ssh/authorized_keys</code>，且 <code>/etc/ssh/sshd_config</code> 开启了 <code>PubkeyAuthentication yes</code>。</td>
              </tr>
              <tr>
                <td><strong>未找到运行中的 K8s Pod</strong></td>
                <td>核对 <code>namespace</code> 与 <code>podSelector</code> 拼写；若远端使用了非默认 kubeconfig，请在高级选项中填写 <code>k8s.kubeconfig</code>。</td>
              </tr>
              <tr>
                <td><strong>curl 退出码 7（无法连接 Socket）</strong></td>
                <td>Pod 内不存在该 <code>socketPath</code> 或模型服务尚未启动完毕；多容器 Pod 请在高级选项中指定正确的 <code>k8s.container</code>。</td>
              </tr>
              <tr>
                <td><strong>对话中途 Pod 被重建/驱逐</strong></td>
                <td>插件内置 <strong>Pod 漂移自愈</strong>：单个会话连续重建失败 2 次会自动重新执行 <code>kubectl get pods</code> 刷新 Pod 名称并恢复连接池。</td>
              </tr>
              <tr>
                <td><strong>多环境模型名冲突</strong></td>
                <td>每个环境的模型都会以 <code>&lt;环境ID&gt;/&lt;模型名&gt;</code> 暴露（如 <code>nce-dev/qwen3.6-27b</code>），互不冲突；也可以在左侧开关临时停用不需要的环境。</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-primary" data-close-modal="guideModal">我知道了</button>
      </div>
    </div>
  </div>

  <!-- Toast container -->
  <div id="toastWrap" class="toast-wrap"></div>

  <script>
    (function () {
      const state = {
        mode: "standalone",
        configPath: "",
        transportTypes: [],
        config: { idleTimeoutMs: 600000, defaultEnv: "", environments: {} },
        selectedEnvId: null,
        testStatus: {}, // envId -> 'idle' | 'testing' | 'ok' | 'fail'
        pendingByEnv: {}, // envId -> string[]
        dirty: false,
        exportTargetIds: null, // null = all, string[] = selected
        lastImportPreview: null,
        lastImportFileName: "",
      };

      // ─── Helpers ────────────────────────────────────────────────────────
      const $ = (id) => document.getElementById(id);

      function toast(msg, type = "info", duration = 3500) {
        const el = document.createElement("div");
        el.className = "toast " + type;
        el.textContent = msg;
        $("toastWrap").appendChild(el);
        setTimeout(() => { el.remove(); }, duration);
      }

      async function copyText(text) {
        try {
          await navigator.clipboard.writeText(text);
          toast("已复制到剪贴板", "success", 2000);
        } catch {
          const ta = document.createElement("textarea");
          ta.value = text;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand("copy");
          ta.remove();
          toast("已复制到剪贴板", "success", 2000);
        }
      }

      async function api(path, opts = {}) {
        let res;
        try {
          res = await fetch(path, {
            headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
            ...opts,
          });
        } catch (err) {
          throw new Error(
            "无法连接到本地配置服务（可能已完成配置并自动关闭，或 Magpie 登录窗口已取消）。请回到 Magpie 重新点击连接打开新的配置页，或使用 npm run ui 独立启动。"
          );
        }
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || ("请求失败: HTTP " + res.status));
        }
        return data;
      }

      function markDirty(flag = true) {
        state.dirty = flag;
        $("dirtyIndicator").classList.toggle("hidden", !flag);
      }

      function openModal(id) { $(id).classList.add("open"); }
      function closeModal(id) { $(id).classList.remove("open"); }

      function setTheme(theme) {
        document.documentElement.setAttribute("data-theme", theme);
        localStorage.setItem("magpie-portal-theme", theme);
        $("themeToggleBtn").textContent = theme === "dark" ? "🌙" : "☀️";
      }

      function initTheme() {
        const saved = localStorage.getItem("magpie-portal-theme");
        if (saved === "light" || saved === "dark") {
          setTheme(saved);
        } else {
          const prefersLight = window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches;
          setTheme(prefersLight ? "light" : "dark");
        }
      }

      function computePendingFields(env) {
        const missing = [];
        if (!env) return missing;
        if (env.type === "k8s-unix-socket") {
          if (!env.ssh?.host?.trim()) missing.push("ssh.host");
          if (!env.k8s?.namespace?.trim()) missing.push("k8s.namespace");
          if (!env.k8s?.podSelector?.trim()) missing.push("k8s.podSelector");
          if (!env.socketPath?.trim()) missing.push("socketPath");
        }
        if (!Array.isArray(env.models) || env.models.length === 0) missing.push("models");
        return missing;
      }

      function getSelectedEnv() {
        if (!state.selectedEnvId) return null;
        return state.config.environments[state.selectedEnvId] || null;
      }

      // ─── Render Sidebar ─────────────────────────────────────────────────
      function renderSidebar() {
        const list = $("envList");
        list.innerHTML = "";
        const ids = Object.keys(state.config.environments);
        const enabledCount = ids.filter((id) => state.config.environments[id].enabled).length;
        $("envStatsText").textContent = ids.length + " 个环境（" + enabledCount + " 个已启用）";

        if (ids.length === 0) {
          list.innerHTML = '<div style="padding:20px 10px; text-align:center; color:var(--text-dim); font-size:12.5px">暂无配置的环境<br/>点击上方「+ 新增环境」或「导入配置」开始</div>';
          return;
        }

        for (const envId of ids) {
          const env = state.config.environments[envId];
          const pending = computePendingFields(env);
          const tStatus = state.testStatus[envId] || "idle";

          const card = document.createElement("div");
          card.className = "env-card" + (envId === state.selectedEnvId ? " active" : "");
          card.dataset.envId = envId;

          const dotClass = tStatus === "ok" ? "ok" : tStatus === "fail" ? "fail" : tStatus === "testing" ? "testing" : "";
          const isDefault = state.config.defaultEnv === envId;

          card.innerHTML =
            '<div class="env-card-top">' +
              '<div class="env-card-name-wrap">' +
                '<span class="status-dot ' + dotClass + '" title="测试状态: ' + tStatus + '"></span>' +
                '<span class="env-card-name"></span>' +
              '</div>' +
              '<label class="switch" title="启用/禁用该环境">' +
                '<input type="checkbox" class="env-enable-toggle" ' + (env.enabled ? "checked" : "") + ' />' +
                '<span class="slider"></span>' +
              '</label>' +
            '</div>' +
            '<div class="env-card-meta">' +
              '<span class="badge">' + escapeHtml(env.type || "k8s-unix-socket") + '</span>' +
              '<span class="badge">' + (env.models?.length || 0) + ' 个模型</span>' +
              (isDefault ? '<span class="badge primary">默认</span>' : '') +
              (pending.length > 0 ? '<span class="badge warn">待补填 ' + pending.length + ' 项</span>' : '') +
            '</div>';

          card.querySelector(".env-card-name").textContent = envId;

          card.addEventListener("click", (e) => {
            if (e.target.closest(".switch")) return;
            syncFormToState();
            state.selectedEnvId = envId;
            renderAll();
          });

          const toggle = card.querySelector(".env-enable-toggle");
          toggle.addEventListener("change", () => {
            env.enabled = toggle.checked;
            markDirty(true);
            renderSidebar();
            renderModelPreview();
          });

          list.appendChild(card);
        }
      }

      function escapeHtml(str) {
        return String(str ?? "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;");
      }

      // ─── Render Editor ──────────────────────────────────────────────────
      function renderModelPreview() {
        const env = getSelectedEnv();
        if (!env || !state.selectedEnvId) return;
        const enabledIds = Object.keys(state.config.environments).filter(
          (id) => state.config.environments[id].enabled
        );
        const models = env.models || [];
        if (!env.enabled) {
          $("modelPreviewText").textContent = "（当前环境已禁用，不会暴露到 Magpie）";
          return;
        }
        if (models.length === 0) {
          $("modelPreviewText").textContent = "（请先在下方添加至少 1 个模型）";
          return;
        }
        const prefixed = models.map((m) => state.selectedEnvId + "/" + m).join(", ");
        const suffix = enabledIds.length === 1 ? "  （单环境同时兼容简写：" + models.join(", ") + "）" : "";
        $("modelPreviewText").textContent = prefixed + suffix;
      }

      function renderModelTags() {
        const env = getSelectedEnv();
        const wrap = $("modelTagList");
        wrap.innerHTML = "";
        if (!env) return;
        const models = env.models || [];
        if (models.length === 0) {
          wrap.innerHTML = '<span class="field-help">尚未添加模型，请在下方输入框填写模型名后按回车。</span>';
          return;
        }
        models.forEach((m, idx) => {
          const chip = document.createElement("span");
          chip.className = "tag-chip";
          chip.innerHTML = '<span></span><button type="button" title="移除模型">×</button>';
          chip.querySelector("span").textContent = m;
          chip.querySelector("button").addEventListener("click", () => {
            env.models.splice(idx, 1);
            markDirty(true);
            renderModelTags();
            renderModelPreview();
            renderPendingHighlight();
            renderSidebar();
          });
          wrap.appendChild(chip);
        });
      }

      function renderHeadersEditor() {
        const env = getSelectedEnv();
        const box = $("headersContainer");
        box.innerHTML = "";
        if (!env) return;
        const entries = Object.entries(env.headers || {});
        if (entries.length === 0) {
          box.innerHTML = '<div class="field-help">暂无自定义 Header。点击「+ 添加 Header」可附加鉴权或路由头。</div>';
          return;
        }
        entries.forEach(([k, v], idx) => {
          const row = document.createElement("div");
          row.className = "header-row";
          row.innerHTML =
            '<input type="text" class="mono hdr-key" placeholder="Header 名称，如 X-Tenant-Id" />' +
            '<input type="text" class="mono hdr-val" placeholder="Header 值" />' +
            '<button type="button" class="btn btn-sm btn-danger">删除</button>';
          const kInput = row.querySelector(".hdr-key");
          const vInput = row.querySelector(".hdr-val");
          kInput.value = k;
          vInput.value = v;

          const updateHeaders = () => {
            const nextHeaders = {};
            box.querySelectorAll(".header-row").forEach((r) => {
              const nk = r.querySelector(".hdr-key").value.trim();
              const nv = r.querySelector(".hdr-val").value;
              if (nk) nextHeaders[nk] = nv;
            });
            env.headers = nextHeaders;
            markDirty(true);
          };
          kInput.addEventListener("input", updateHeaders);
          vInput.addEventListener("input", updateHeaders);
          row.querySelector("button").addEventListener("click", () => {
            row.remove();
            updateHeaders();
            if (Object.keys(env.headers).length === 0) renderHeadersEditor();
          });
          box.appendChild(row);
        });
      }

      function renderPendingHighlight() {
        const env = getSelectedEnv();
        if (!env) return;
        const pending = computePendingFields(env);
        const labelMap = {
          "ssh.host": "SSH 主机地址",
          "k8s.namespace": "K8s 命名空间",
          "k8s.podSelector": "Pod 标签选择器",
          "socketPath": "Unix Socket 路径",
          "models": "模型列表",
        };
        if (pending.length > 0) {
          $("pendingBanner").classList.remove("hidden");
          $("pendingFieldsText").textContent = pending.map((f) => labelMap[f] || f).join("、");
        } else {
          $("pendingBanner").classList.add("hidden");
        }
        $("fieldSshHost").classList.toggle("pending-field", pending.includes("ssh.host"));
        $("fieldK8sNamespace").classList.toggle("pending-field", pending.includes("k8s.namespace"));
        $("fieldK8sSelector").classList.toggle("pending-field", pending.includes("k8s.podSelector"));
        $("fieldSocketPath").classList.toggle("pending-field", pending.includes("socketPath"));
        $("newModelInput").classList.toggle("pending-field", pending.includes("models"));
      }

      function renderEditor() {
        const env = getSelectedEnv();
        const hasEnv = Boolean(env);
        $("emptyStateView").classList.toggle("hidden", hasEnv);
        $("editorView").classList.toggle("hidden", !hasEnv);
        $("testConnBtn").disabled = !hasEnv;
        $("exportEnvBtn").disabled = !hasEnv;
        $("deleteEnvBtn").disabled = !hasEnv;

        if (!hasEnv) return;

        $("fieldEnvId").value = state.selectedEnvId;
        $("fieldIsDefault").checked = state.config.defaultEnv === state.selectedEnvId;

        const typeSelect = $("fieldType");
        typeSelect.innerHTML = "";
        const types = state.transportTypes.length > 0
          ? state.transportTypes
          : [{ type: "k8s-unix-socket", label: "K8s Unix Socket (SSH + kubectl exec)" }];
        for (const t of types) {
          const opt = document.createElement("option");
          opt.value = t.type;
          opt.textContent = t.label || t.type;
          typeSelect.appendChild(opt);
        }
        typeSelect.value = env.type || "k8s-unix-socket";

        $("fieldSshHost").value = env.ssh?.host || "";
        $("fieldSshPort").value = env.ssh?.port ?? 22;
        $("fieldK8sNamespace").value = env.k8s?.namespace || "";
        $("fieldK8sSelector").value = env.k8s?.podSelector || "";
        $("fieldSocketPath").value = env.socketPath || "/var/run/llm.sock";
        $("fieldApiPath").value = env.apiPath ?? "/v1";

        $("fieldIdentityFile").value = env.ssh?.identityFile || "";
        $("fieldSshJump").value = env.ssh?.jump || "";
        $("fieldK8sContainer").value = env.k8s?.container || "";
        $("fieldKubeconfig").value = env.k8s?.kubeconfig || "";
        $("fieldPoolSize").value = env.poolSize ?? 2;
        $("fieldReqTimeout").value = env.requestTimeoutMs ?? 600000;
        $("fieldIdleTimeout").value = state.config.idleTimeoutMs ?? 600000;

        renderModelTags();
        renderHeadersEditor();
        renderModelPreview();
        renderPendingHighlight();
      }

      function renderAll() {
        renderSidebar();
        renderEditor();
      }

      function syncFormToState() {
        const env = getSelectedEnv();
        if (!env) return;

        const newId = $("fieldEnvId").value.trim();
        if (newId && newId !== state.selectedEnvId && /^[a-zA-Z0-9._-]+$/.test(newId)) {
          if (!state.config.environments[newId]) {
            const oldId = state.selectedEnvId;
            // Rebuild object preserving order
            const nextEnvs = {};
            for (const [k, v] of Object.entries(state.config.environments)) {
              nextEnvs[k === oldId ? newId : k] = v;
            }
            state.config.environments = nextEnvs;
            if (state.config.defaultEnv === oldId) state.config.defaultEnv = newId;
            if (state.testStatus[oldId]) {
              state.testStatus[newId] = state.testStatus[oldId];
              delete state.testStatus[oldId];
            }
            state.selectedEnvId = newId;
          }
        }

        const current = getSelectedEnv();
        if (!current) return;
        current.type = $("fieldType").value || "k8s-unix-socket";
        current.ssh = {
          host: $("fieldSshHost").value.trim(),
          port: parseInt($("fieldSshPort").value, 10) || 22,
          identityFile: $("fieldIdentityFile").value.trim(),
          jump: $("fieldSshJump").value.trim(),
        };
        current.k8s = {
          namespace: $("fieldK8sNamespace").value.trim(),
          podSelector: $("fieldK8sSelector").value.trim(),
          container: $("fieldK8sContainer").value.trim(),
          kubeconfig: $("fieldKubeconfig").value.trim(),
        };
        current.socketPath = $("fieldSocketPath").value.trim();
        current.apiPath = $("fieldApiPath").value.trim();
        current.poolSize = parseInt($("fieldPoolSize").value, 10) || 2;
        current.requestTimeoutMs = parseInt($("fieldReqTimeout").value, 10) || 600000;
        state.config.idleTimeoutMs = parseInt($("fieldIdleTimeout").value, 10) || 600000;
        if ($("fieldIsDefault").checked) {
          state.config.defaultEnv = state.selectedEnvId;
        }
      }

      // ─── Actions ────────────────────────────────────────────────────────
      function addNewEnvironment() {
        syncFormToState();
        let base = "env-1";
        let idx = 1;
        while (state.config.environments[base]) {
          idx += 1;
          base = "env-" + idx;
        }
        state.config.environments[base] = {
          enabled: true,
          type: "k8s-unix-socket",
          ssh: { host: "", port: 22, identityFile: "", jump: "" },
          k8s: { namespace: "llm", podSelector: "app=sidecar", container: "", kubeconfig: "" },
          socketPath: "/var/run/llm.sock",
          apiPath: "/v1",
          poolSize: 2,
          requestTimeoutMs: 600000,
          headers: {},
          models: [],
        };
        if (!state.config.defaultEnv) state.config.defaultEnv = base;
        state.selectedEnvId = base;
        markDirty(true);
        $("testResultCard").classList.add("hidden");
        $("sshGuideCard").classList.add("hidden");
        renderAll();
        $("fieldEnvId").focus();
        $("fieldEnvId").select();
      }

      function addModelsFromInput() {
        const env = getSelectedEnv();
        if (!env) return;
        const raw = $("newModelInput").value.trim();
        if (!raw) return;
        const parts = raw.split(/[\\n,]+/).map((s) => s.trim()).filter(Boolean);
        let added = 0;
        for (const p of parts) {
          if (!env.models.includes(p)) {
            env.models.push(p);
            added += 1;
          }
        }
        $("newModelInput").value = "";
        if (added > 0) {
          markDirty(true);
          renderModelTags();
          renderModelPreview();
          renderPendingHighlight();
          renderSidebar();
        }
      }

      async function saveConfig(finish = false) {
        syncFormToState();
        const endpoint = finish ? "/api/complete" : "/api/config";
        try {
          const res = await api(endpoint, {
            method: "POST",
            body: JSON.stringify({ config: state.config }),
          });
          state.config = res.config;
          if (state.selectedEnvId && !state.config.environments[state.selectedEnvId]) {
            state.selectedEnvId = Object.keys(state.config.environments)[0] || null;
          }
          markDirty(false);
          renderAll();

          if (res.warnings && res.warnings.length > 0) {
            toast("已保存，但有提示：" + res.warnings[0], "warn", 4500);
          } else {
            toast(finish ? "配置已保存并生效！" : "配置已保存", "success");
          }

          if (finish && state.mode === "oauth") {
            const banner = document.createElement("div");
            banner.className = "callout success";
            banner.innerHTML = '<div>🎉</div><div><strong>配置已完成并同步至 Magpie！</strong> 本临时配置服务已关闭，请关闭此浏览器标签页并回到 Magpie 使用模型；如需再次修改请重新在 Magpie 中点击连接。</div>';
            document.querySelector(".workspace-inner").prepend(banner);
            // Disable server-backed controls so user does not hit closed temporary server on stale tab
            ["saveBtn", "saveAndFinishBtn", "testConnBtn", "openImportBtn", "welcomeImportBtn", "discoverModelsBtn", "quickProbeSshBtn", "reprobeSshBtn"].forEach((id) => {
              const el = $(id);
              if (el) el.disabled = true;
            });
          }
        } catch (err) {
          toast("保存失败：" + err.message, "error", 5000);
        }
      }

      // ─── SSH Keyless Auth Guide ─────────────────────────────────────────
      async function showSshGuide() {
        syncFormToState();
        const env = getSelectedEnv();
        if (!env) {
          toast("请先选中或新建一个环境", "warn");
          return;
        }
        $("sshGuideCard").classList.remove("hidden");
        $("sshPubKeyText").textContent = "正在检测 / 生成本机 ed25519 公钥...";
        $("sshReprobeStatus").textContent = "请按上方步骤操作，然后点击「重新检测免密」。";
        try {
          const data = await api("/api/ssh/ensure-key", {
            method: "POST",
            body: JSON.stringify({ ssh: env.ssh }),
          });
          $("sshPubPathText").textContent = data.pubPath + (data.created ? "（已自动为您新生成）" : "");
          $("sshPubKeyText").textContent = data.publicKey;
          $("sshLocalCmdText").textContent = data.commands.localOneLiner;
          $("sshRemoteCmdText").textContent = data.commands.remoteSnippet;
          $("sshGuideCard").scrollIntoView({ behavior: "smooth", block: "nearest" });
        } catch (err) {
          $("sshPubKeyText").textContent = "密钥生成或读取失败：" + err.message;
          toast(err.message, "error", 5000);
        }
      }

      async function probeSshOnly() {
        syncFormToState();
        const env = getSelectedEnv();
        if (!env) return;
        $("sshReprobeStatus").textContent = "正在检测免密连接...";
        try {
          const res = await api("/api/ssh/probe", {
            method: "POST",
            body: JSON.stringify({ ssh: env.ssh }),
          });
          if (res.ok) {
            $("sshReprobeStatus").textContent = "✅ 免密认证已通过！（耗时 " + res.latencyMs + "ms）";
            toast("SSH 免密检测通过！", "success");
          } else {
            $("sshReprobeStatus").textContent = "❌ " + res.reason + " — " + res.hint;
            if (res.category === "auth" || res.category === "keyfile") {
              await showSshGuide();
            } else {
              toast(res.reason, "error", 5000);
            }
          }
        } catch (err) {
          $("sshReprobeStatus").textContent = "检测出错：" + err.message;
          toast(err.message, "error");
        }
      }

      // ─── 3-Step Live Connectivity Test ──────────────────────────────────
      function setStepUI(stepNum, status, detail, hint) {
        const card = $("testStep" + stepNum);
        const icon = $("testStep" + stepNum + "Icon");
        const detailEl = $("testStep" + stepNum + "Detail");
        const hintEl = $("testStep" + stepNum + "Hint");

        card.className = "step-item " + (status || "");
        icon.textContent =
          status === "passed" ? "✓" :
          status === "failed" ? "✕" :
          status === "running" ? "…" :
          status === "skipped" ? "–" : String(stepNum);
        detailEl.textContent = detail || "";
        if (hint) {
          hintEl.textContent = "修复建议：" + hint;
          hintEl.classList.remove("hidden");
        } else {
          hintEl.classList.add("hidden");
        }
      }

      async function runConnectivityTest() {
        syncFormToState();
        const env = getSelectedEnv();
        const envId = state.selectedEnvId;
        if (!env || !envId) return;

        $("testResultCard").classList.remove("hidden");
        setStepUI(1, "running", "准备开始测试...", "");
        setStepUI(2, "", "等待执行...", "");
        setStepUI(3, "", "等待执行...", "");

        state.testStatus[envId] = "testing";
        renderSidebar();
        $("testConnBtn").disabled = true;
        $("testConnBtn").textContent = "⏳ 测试中...";

        try {
          const resp = await fetch("/api/test", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ envId, env }),
          });
          const reader = resp.body.getReader();
          const decoder = new TextDecoder();
          let buf = "";

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            const lines = buf.split("\\n");
            buf = lines.pop() || "";

            for (const line of lines) {
              if (!line.trim()) continue;
              const evt = JSON.parse(line);
              if (evt.done) {
                state.testStatus[envId] = evt.ok ? "ok" : "fail";
                renderSidebar();
                if (evt.ok) {
                  toast("全部 3 步连通性测试通过！", "success");
                  $("sshGuideCard").classList.add("hidden");
                }
                continue;
              }
              if (evt.step) {
                setStepUI(evt.step, evt.status, evt.error || evt.detail, evt.hint || "");
                if (evt.needSshGuide) {
                  showSshGuide();
                }
              }
            }
          }
        } catch (err) {
          state.testStatus[envId] = "fail";
          renderSidebar();
          toast("连通性测试请求异常：" + err.message, "error", 5000);
        } finally {
          $("testConnBtn").disabled = false;
          $("testConnBtn").textContent = "🧪 测试连接";
        }
      }

      // ─── Auto-discover Models ───────────────────────────────────────────
      async function discoverModels() {
        syncFormToState();
        const env = getSelectedEnv();
        if (!env) return;
        $("discoverModelsBtn").disabled = true;
        $("discoverModelsBtn").textContent = "⏳ 探测中...";
        try {
          const res = await api("/api/models/discover", {
            method: "POST",
            body: JSON.stringify({ envId: state.selectedEnvId, env }),
          });
          const found = res.models || [];
          if (found.length === 0) {
            toast("服务端 /models 返回为空，请手动输入模型名称", "warn");
          } else {
            let added = 0;
            for (const m of found) {
              if (!env.models.includes(m)) {
                env.models.push(m);
                added += 1;
              }
            }
            markDirty(true);
            renderModelTags();
            renderModelPreview();
            renderPendingHighlight();
            renderSidebar();
            toast("探测成功（Pod: " + (res.pod || "-") + "），共发现 " + found.length + " 个模型（新增 " + added + " 个）", "success");
          }
        } catch (err) {
          toast("自动探测模型失败：" + err.message, "error", 5000);
        } finally {
          $("discoverModelsBtn").disabled = false;
          $("discoverModelsBtn").textContent = "✨ 从服务端自动探测模型";
        }
      }

      // ─── Import Flow ────────────────────────────────────────────────────
      async function runImportPreview() {
        const raw = $("importTextarea").value.trim();
        $("importErrorBox").classList.add("hidden");
        if (!raw) {
          $("importPreviewBox").classList.add("hidden");
          $("confirmImportBtn").disabled = true;
          return;
        }
        try {
          syncFormToState();
          const res = await api("/api/import/preview", {
            method: "POST",
            body: JSON.stringify({
              raw,
              fileName: state.lastImportFileName,
              currentConfig: state.config,
            }),
          });
          state.lastImportPreview = res;
          $("importPreviewBox").classList.remove("hidden");
          $("importFormatBadge").textContent = res.formatLabel;
          const itemsEl = $("importPreviewItems");
          itemsEl.innerHTML = "";
          for (const item of res.items) {
            const row = document.createElement("div");
            row.style.cssText = "display:flex; align-items:center; justify-content:space-between; gap:8px; padding:6px 8px; border-radius:6px; background:var(--bg-input)";
            row.innerHTML =
              '<span><strong style="font-family:var(--font-mono)">' + escapeHtml(item.envId) + '</strong> · ' +
                escapeHtml(item.type) + ' · ' + item.modelsCount + ' 个模型</span>' +
              '<span>' +
                (item.hasConflict ? '<span class="badge warn">同名冲突</span> ' : '') +
                (item.pendingFields.length > 0 ? '<span class="badge warn">待补填: ' + escapeHtml(item.pendingFields.join(", ")) + '</span>' : '<span class="badge ok">字段完整</span>') +
              '</span>';
            itemsEl.appendChild(row);
          }
          if (res.conflicts && res.conflicts.length > 0) {
            $("importConflictBox").classList.remove("hidden");
            $("importConflictNames").textContent = res.conflicts.join("、");
          } else {
            $("importConflictBox").classList.add("hidden");
          }
          $("confirmImportBtn").disabled = false;
        } catch (err) {
          $("importPreviewBox").classList.add("hidden");
          $("importErrorBox").textContent = "❌ " + err.message;
          $("importErrorBox").classList.remove("hidden");
          $("confirmImportBtn").disabled = true;
        }
      }

      async function confirmImport() {
        const raw = $("importTextarea").value.trim();
        if (!raw) return;
        const strategy = document.querySelector('input[name="conflictStrategy"]:checked')?.value || "overwrite";
        try {
          syncFormToState();
          const res = await api("/api/import/apply", {
            method: "POST",
            body: JSON.stringify({
              raw,
              fileName: state.lastImportFileName,
              currentConfig: state.config,
              conflictStrategy: strategy,
            }),
          });
          state.config = res.config;
          if (res.importedEnvIds && res.importedEnvIds.length > 0) {
            state.selectedEnvId = res.importedEnvIds[0];
          }
          markDirty(true);
          closeModal("importModal");
          renderAll();
          const pendingCount = Object.keys(res.pendingByEnv || {}).length;
          toast(
            "成功导入 " + res.importedEnvIds.length + " 个环境" +
              (pendingCount > 0 ? "（请补填标黄的缺失字段后保存）" : "，请点击「保存」使其生效"),
            pendingCount > 0 ? "warn" : "success",
            4500
          );
        } catch (err) {
          toast("导入失败：" + err.message, "error", 5000);
        }
      }

      // ─── Export Flow ────────────────────────────────────────────────────
      async function refreshExportPreview() {
        syncFormToState();
        const sanitize = $("exportSanitizeCheck").checked;
        try {
          const res = await api("/api/export", {
            method: "POST",
            body: JSON.stringify({
              config: state.config,
              envIds: state.exportTargetIds,
              sanitize,
            }),
          });
          $("exportPreviewTextarea").value = JSON.stringify(res.data, null, 2);
          const strippedList = [];
          for (const [envId, fields] of Object.entries(res.strippedByEnv || {})) {
            strippedList.push(envId + ": " + fields.join(", "));
          }
          if (sanitize) {
            $("exportSanitizeInfo").classList.remove("hidden");
            $("exportSanitizeInfo").innerHTML =
              "<div>🛡️</div><div><strong>脱敏保护已开启</strong>：" +
              (strippedList.length > 0
                ? "已自动移除敏感字段（" + escapeHtml(strippedList.join("；")) + "）。"
                : "未检测到敏感私钥路径或认证 Header，可安全分享给同事。") +
              "</div>";
          } else {
            $("exportSanitizeInfo").classList.add("hidden");
          }
        } catch (err) {
          toast("导出预览失败：" + err.message, "error");
        }
      }

      function openExportModal(envIds) {
        state.exportTargetIds = envIds;
        $("exportModalTitle").textContent =
          envIds && envIds.length === 1
            ? "📤 导出环境：" + envIds[0]
            : "📤 导出全部环境配置";
        $("exportSanitizeCheck").checked = true;
        openModal("exportModal");
        refreshExportPreview();
      }

      // ─── Bind Events ────────────────────────────────────────────────────
      function bindEvents() {
        $("themeToggleBtn").addEventListener("click", () => {
          const cur = document.documentElement.getAttribute("data-theme");
          setTheme(cur === "dark" ? "light" : "dark");
        });

        $("configPathPill").addEventListener("click", () => copyText(state.configPath));
        $("openGuideBtn").addEventListener("click", () => openModal("guideModal"));
        $("welcomeGuideBtn").addEventListener("click", () => openModal("guideModal"));
        $("openSshHelperBtn").addEventListener("click", showSshGuide);
        $("quickProbeSshBtn").addEventListener("click", probeSshOnly);
        $("reprobeSshBtn").addEventListener("click", probeSshOnly);
        $("closeSshGuideBtn").addEventListener("click", () => $("sshGuideCard").classList.add("hidden"));
        $("closeTestCardBtn").addEventListener("click", () => $("testResultCard").classList.add("hidden"));

        $("addEnvBtn").addEventListener("click", addNewEnvironment);
        $("welcomeAddBtn").addEventListener("click", addNewEnvironment);

        $("openImportBtn").addEventListener("click", () => {
          $("importTextarea").value = "";
          $("importPreviewBox").classList.add("hidden");
          $("importErrorBox").classList.add("hidden");
          $("confirmImportBtn").disabled = true;
          state.lastImportFileName = "";
          openModal("importModal");
        });
        $("welcomeImportBtn").addEventListener("click", () => $("openImportBtn").click());

        $("exportAllBtn").addEventListener("click", () => openExportModal(null));
        $("exportEnvBtn").addEventListener("click", () => {
          if (state.selectedEnvId) openExportModal([state.selectedEnvId]);
        });

        $("deleteEnvBtn").addEventListener("click", () => {
          if (!state.selectedEnvId) return;
          const id = state.selectedEnvId;
          if (!confirm('确定要删除环境 "' + id + '" 吗？（点击「保存」后写入磁盘）')) return;
          delete state.config.environments[id];
          delete state.testStatus[id];
          const remaining = Object.keys(state.config.environments);
          if (state.config.defaultEnv === id) {
            state.config.defaultEnv = remaining[0] || "";
          }
          state.selectedEnvId = remaining[0] || null;
          markDirty(true);
          $("testResultCard").classList.add("hidden");
          $("sshGuideCard").classList.add("hidden");
          renderAll();
        });

        $("saveBtn").addEventListener("click", () => saveConfig(false));
        $("saveAndFinishBtn").addEventListener("click", () => saveConfig(true));
        $("testConnBtn").addEventListener("click", runConnectivityTest);
        $("discoverModelsBtn").addEventListener("click", discoverModels);

        $("addModelBtn").addEventListener("click", addModelsFromInput);
        $("newModelInput").addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            addModelsFromInput();
          }
        });

        $("addHeaderBtn").addEventListener("click", () => {
          const env = getSelectedEnv();
          if (!env) return;
          const box = $("headersContainer");
          if (Object.keys(env.headers || {}).length === 0) box.innerHTML = "";
          const row = document.createElement("div");
          row.className = "header-row";
          row.innerHTML =
            '<input type="text" class="mono hdr-key" placeholder="Header 名称，如 Authorization" />' +
            '<input type="text" class="mono hdr-val" placeholder="Header 值" />' +
            '<button type="button" class="btn btn-sm btn-danger">删除</button>';
          const syncHeaders = () => {
            const nextHeaders = {};
            box.querySelectorAll(".header-row").forEach((r) => {
              const nk = r.querySelector(".hdr-key").value.trim();
              const nv = r.querySelector(".hdr-val").value;
              if (nk) nextHeaders[nk] = nv;
            });
            env.headers = nextHeaders;
            markDirty(true);
          };
          row.querySelector(".hdr-key").addEventListener("input", syncHeaders);
          row.querySelector(".hdr-val").addEventListener("input", syncHeaders);
          row.querySelector("button").addEventListener("click", () => {
            row.remove();
            syncHeaders();
            if (Object.keys(env.headers).length === 0) renderHeadersEditor();
          });
          box.appendChild(row);
          row.querySelector(".hdr-key").focus();
        });

        // Live sync on form inputs
        const formFieldIds = [
          "fieldEnvId", "fieldType", "fieldIsDefault",
          "fieldSshHost", "fieldSshPort",
          "fieldK8sNamespace", "fieldK8sSelector",
          "fieldSocketPath", "fieldApiPath",
          "fieldIdentityFile", "fieldSshJump",
          "fieldK8sContainer", "fieldKubeconfig",
          "fieldPoolSize", "fieldReqTimeout", "fieldIdleTimeout",
        ];
        for (const fid of formFieldIds) {
          $(fid).addEventListener("input", () => {
            syncFormToState();
            markDirty(true);
            renderPendingHighlight();
            renderModelPreview();
            renderSidebar();
          });
          $(fid).addEventListener("change", () => {
            syncFormToState();
            markDirty(true);
            renderPendingHighlight();
            renderModelPreview();
            renderSidebar();
          });
        }

        // Import modal drag/drop & paste
        const dz = $("importDropzone");
        const fi = $("importFileInput");
        dz.addEventListener("click", () => fi.click());
        dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("dragover"); });
        dz.addEventListener("dragleave", () => dz.classList.remove("dragover"));
        dz.addEventListener("drop", (e) => {
          e.preventDefault();
          dz.classList.remove("dragover");
          const file = e.dataTransfer?.files?.[0];
          if (file) readImportFile(file);
        });
        fi.addEventListener("change", () => {
          const file = fi.files?.[0];
          if (file) readImportFile(file);
          fi.value = "";
        });

        function readImportFile(file) {
          state.lastImportFileName = file.name;
          const reader = new FileReader();
          reader.onload = () => {
            $("importTextarea").value = String(reader.result || "");
            runImportPreview();
          };
          reader.readAsText(file);
        }

        let importDebounce = null;
        $("importTextarea").addEventListener("input", () => {
          clearTimeout(importDebounce);
          importDebounce = setTimeout(runImportPreview, 200);
        });

        $("fillLegacyExampleBtn").addEventListener("click", () => {
          state.lastImportFileName = "remote-config.json";
          $("importTextarea").value = JSON.stringify({
            localPort: 18080,
            k8sNamespace: "llm",
            k8sPodSelector: "app=sidecar",
            socketPath: "/var/run/llm.sock",
            apiPath: "/v1",
            poolSize: 2
          }, null, 2);
          runImportPreview();
        });

        $("fillModernExampleBtn").addEventListener("click", () => {
          state.lastImportFileName = "portal.json";
          $("importTextarea").value = JSON.stringify({
            idleTimeoutMs: 600000,
            defaultEnv: "nce-dev",
            environments: {
              "nce-dev": {
                enabled: true,
                type: "k8s-unix-socket",
                ssh: { host: "root@10.176.225.12", port: 22, identityFile: "", jump: "" },
                k8s: { namespace: "llm", podSelector: "app=sidecar", container: "", kubeconfig: "" },
                socketPath: "/var/run/llm.sock",
                apiPath: "/v1",
                poolSize: 2,
                requestTimeoutMs: 600000,
                headers: {},
                models: ["qwen3.6-27b"]
              }
            }
          }, null, 2);
          runImportPreview();
        });

        $("confirmImportBtn").addEventListener("click", confirmImport);

        // Export modal actions
        $("exportSanitizeCheck").addEventListener("change", refreshExportPreview);
        $("copyExportBtn").addEventListener("click", () => copyText($("exportPreviewTextarea").value));
        $("downloadExportBtn").addEventListener("click", () => {
          const content = $("exportPreviewTextarea").value;
          const blob = new Blob([content], { type: "application/json;charset=utf-8" });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = state.exportTargetIds?.length === 1
            ? "magpie-portal-" + state.exportTargetIds[0] + ".json"
            : "magpie-portal-config.json";
          a.click();
          URL.revokeObjectURL(url);
          toast("配置文件已开始下载", "success");
        });

        // Generic modal close & copy buttons
        document.querySelectorAll("[data-close-modal]").forEach((btn) => {
          btn.addEventListener("click", () => closeModal(btn.dataset.closeModal));
        });
        document.querySelectorAll(".modal-backdrop").forEach((bd) => {
          bd.addEventListener("click", (e) => {
            if (e.target === bd) bd.classList.remove("open");
          });
        });
        document.querySelectorAll("[data-copy-target]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const target = $(btn.dataset.copyTarget);
            if (target) copyText(target.textContent);
          });
        });

        // Guide tabs
        document.querySelectorAll("[data-guide-tab]").forEach((tabBtn) => {
          tabBtn.addEventListener("click", () => {
            const tab = tabBtn.dataset.guideTab;
            document.querySelectorAll("[data-guide-tab]").forEach((b) => b.classList.toggle("active", b === tabBtn));
            document.querySelectorAll(".guide-tab-pane").forEach((p) => p.classList.toggle("hidden", p.id !== "guideTab-" + tab));
          });
        });
      }

      // ─── Bootstrap ──────────────────────────────────────────────────────
      async function bootstrap() {
        initTheme();
        bindEvents();
        try {
          const data = await api("/api/state");
          state.mode = data.mode || "standalone";
          state.configPath = data.configPath || "";
          state.transportTypes = data.transportTypes || [];
          state.config = data.config || { idleTimeoutMs: 600000, defaultEnv: "", environments: {} };
          const envIds = Object.keys(state.config.environments);
          state.selectedEnvId =
            (state.config.defaultEnv && state.config.environments[state.config.defaultEnv] ? state.config.defaultEnv : envIds[0]) || null;

          $("configPathPill").textContent = state.configPath;
          $("modeBadge").textContent = state.mode === "oauth" ? "Magpie 授权配置模式" : "本地独立调试模式";
          $("saveAndFinishBtn").textContent = state.mode === "oauth" ? "✅ 保存并完成" : "✅ 保存并生效";
          renderAll();
        } catch (err) {
          toast("初始化配置页失败：" + err.message, "error", 6000);
        }
      }

      bootstrap();
    })();
  </script>
</body>
</html>`;
}

/**
 * Start the local HTTP configuration server on 127.0.0.1.
 *
 * @param {{
 *   configStore?: ConfigStore,
 *   poolManager?: import('../pool-manager.mjs').PoolManager,
 *   host?: string,
 *   port?: number,
 *   mode?: 'oauth' | 'standalone',
 *   transportOptions?: Record<string, any>,
 * }} [options]
 * @returns {Promise<{
 *   url: string,
 *   port: number,
 *   server: import('node:http').Server,
 *   waitForComplete: () => Promise<{ completed: boolean, cancelled: boolean, config?: any }>,
 *   close: () => Promise<void>,
 * }>}
 */
export async function startConfigServer(options = {}) {
  const configStore = options.configStore || new ConfigStore();
  const host = options.host || "127.0.0.1";
  const port = options.port ?? 0;
  const mode = options.mode || "standalone";
  const transportOptions = options.transportOptions || {};
  const htmlPage = renderConfigPageHtml();

  let resolveComplete;
  let completionSettled = false;
  const completePromise = new Promise((resolve) => {
    resolveComplete = (payload) => {
      if (completionSettled) return;
      completionSettled = true;
      resolve(payload);
    };
  });

  const activeSockets = new Set();
  const isOAuth = mode === "oauth";

  const server = createServer(async (req, res) => {
    const urlObj = new URL(req.url || "/", `http://${host}`);
    const pathname = urlObj.pathname;
    const method = (req.method || "GET").toUpperCase();

    try {
      // Serve single-file HTML UI
      if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const headers = {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        };
        if (isOAuth) headers.Connection = "close";
        res.writeHead(200, headers);
        res.end(htmlPage);
        return;
      }

      // Serve project icon.svg
      if (method === "GET" && pathname === "/icon.svg") {
        const iconPath = join(dirname(fileURLToPath(import.meta.url)), "..", "assets", "icon.svg");
        if (existsSync(iconPath)) {
          const headers = {
            "Content-Type": "image/svg+xml; charset=utf-8",
            "Cache-Control": "no-store",
          };
          if (isOAuth) headers.Connection = "close";
          res.writeHead(200, headers);
          res.end(readFileSync(iconPath));
          return;
        }
      }

      // GET /api/state
      if (method === "GET" && pathname === "/api/state") {
        configStore.reloadIfChanged();
        const config = configStore.getConfig();
        const validation = validateConfig(config);
        sendJson(
          res,
          200,
          {
            mode,
            configPath: configStore.getPath(),
            config,
            transportTypes: listTransportTypes(),
            sshKey: readPublicKey(),
            pendingByEnv: validation.pendingByEnv,
          },
          isOAuth
        );
        return;
      }

      // POST /api/config or POST /api/complete
      if (method === "POST" && (pathname === "/api/config" || pathname === "/api/complete")) {
        const body = await readJsonBody(req);
        const normalized = normalizeConfig(body.config || body);
        const validation = validateConfig(normalized);
        if (!validation.valid) {
          sendJson(
            res,
            400,
            {
              error: validation.errors.join("；"),
              errors: validation.errors,
              warnings: validation.warnings,
            },
            isOAuth
          );
          return;
        }

        const { config: saved, modifiedEnvs, removedEnvs } = configStore.save(normalized);
        // Also ensure poolManager disposes modified/removed environments immediately if passed without listener
        if (options.poolManager && !options.poolManager.configStore) {
          for (const envId of [...modifiedEnvs, ...removedEnvs]) {
            await options.poolManager.disposeEnv(envId);
          }
        }

        sendJson(
          res,
          200,
          {
            ok: true,
            config: saved,
            warnings: validation.warnings,
            modifiedEnvs,
            removedEnvs,
          },
          isOAuth || pathname === "/api/complete"
        );

        if (pathname === "/api/complete") {
          // Resolve right after HTTP response finishes flushing
          res.once("finish", () => {
            setTimeout(() => {
              resolveComplete({ completed: true, cancelled: false, config: saved });
            }, 30);
          });
        }
        return;
      }

      // POST /api/import/preview
      if (method === "POST" && pathname === "/api/import/preview") {
        const body = await readJsonBody(req);
        const currentConfig = body.currentConfig
          ? normalizeConfig(body.currentConfig)
          : configStore.getConfig();
        const preview = previewImport(body.raw, currentConfig, { fileName: body.fileName });
        sendJson(res, 200, preview, isOAuth);
        return;
      }

      // POST /api/import/apply
      if (method === "POST" && pathname === "/api/import/apply") {
        const body = await readJsonBody(req);
        const currentConfig = body.currentConfig
          ? normalizeConfig(body.currentConfig)
          : configStore.getConfig();
        const merged = mergeImportedConfig(currentConfig, body.raw, {
          conflictStrategy: body.conflictStrategy,
          fileName: body.fileName,
        });
        sendJson(res, 200, merged, isOAuth);
        return;
      }

      // POST /api/export
      if (method === "POST" && pathname === "/api/export") {
        const body = await readJsonBody(req);
        const targetConfig = body.config ? normalizeConfig(body.config) : configStore.getConfig();
        const result = exportConfig(targetConfig, {
          envIds: body.envIds,
          sanitize: body.sanitize !== false,
        });
        sendJson(res, 200, result, isOAuth);
        return;
      }

      // POST /api/ssh/ensure-key
      if (method === "POST" && pathname === "/api/ssh/ensure-key") {
        const body = await readJsonBody(req);
        const ssh = body.ssh || {};
        const keyInfo = ensureSshKey(ssh.identityFile || undefined);
        const commands = buildRemoteInstallCommands(ssh, keyInfo.publicKey);
        sendJson(
          res,
          200,
          {
            ...keyInfo,
            commands,
          },
          isOAuth
        );
        return;
      }

      // POST /api/ssh/probe
      if (method === "POST" && pathname === "/api/ssh/probe") {
        const body = await readJsonBody(req);
        const result = await probeKeyAuth(body.ssh || {}, {
          spawnFn: transportOptions.spawnFn,
          sshBinary: transportOptions.sshBinary,
        });
        sendJson(res, 200, result, isOAuth);
        return;
      }

      // POST /api/test (3-step streaming NDJSON test)
      if (method === "POST" && pathname === "/api/test") {
        const body = await readJsonBody(req);
        await handleConnectivityTest(body.envId || "test", body.env || createDefaultEnvironment(), res, transportOptions);
        return;
      }

      // POST /api/models/discover
      if (method === "POST" && pathname === "/api/models/discover") {
        const body = await readJsonBody(req);
        const result = await handleDiscoverModels(body.envId, body.env, transportOptions);
        sendJson(res, 200, result, isOAuth);
        return;
      }

      sendJson(res, 404, { error: `未知接口: ${method} ${pathname}` }, isOAuth);
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 400, { error: err.message || String(err) }, isOAuth);
      } else if (!res.writableEnded) {
        writeNdjson(res, { done: true, ok: false, error: err.message || String(err) });
        res.end();
      }
    }
  });

  server.on("connection", (socket) => {
    activeSockets.add(socket);
    socket.once("close", () => activeSockets.delete(socket));
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, host, resolveListen);
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const url = `http://${host}:${actualPort}`;

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    resolveComplete({ completed: false, cancelled: true });
    // Proactively tear down HTTP/1.1 Keep-Alive sockets so server.close() resolves immediately
    try {
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    } catch {
      // ignore on runtimes without closeAllConnections
    }
    for (const sock of activeSockets) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    activeSockets.clear();
    await new Promise((r) => server.close(() => r()));
  };

  return {
    url,
    port: actualPort,
    server,
    waitForComplete: () => completePromise,
    close,
  };
}

// ─── Standalone CLI Entry (`npm run ui`) ──────────────────────────────────

const isDirectRun =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const portArgIdx = process.argv.indexOf("--port");
  const cliPort =
    portArgIdx !== -1 && process.argv[portArgIdx + 1]
      ? Number(process.argv[portArgIdx + 1])
      : Number(process.env.MAGPIE_PORTAL_UI_PORT || 0);

  const configStore = new ConfigStore();
  startConfigServer({
    configStore,
    host: "127.0.0.1",
    port: Number.isFinite(cliPort) && cliPort >= 0 ? cliPort : 0,
    mode: "standalone",
  })
    .then((handle) => {
      console.log("");
      console.log("  Magpie Portal 可视化配置控制台已启动");
      console.log(`  访问地址: ${handle.url}`);
      console.log(`  配置文件: ${configStore.getPath()}`);
      console.log("  按 Ctrl+C 停止服务");
      console.log("");

      const shutdown = async () => {
        await handle.close();
        process.exit(0);
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    })
    .catch((err) => {
      console.error(`[magpie-portal] 启动配置页失败: ${err.message}`);
      process.exit(1);
    });
}
