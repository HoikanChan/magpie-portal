// config.mjs — Configuration I/O, schema validation, hot-reload, legacy import & sanitized export

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";

export const DEFAULT_IDLE_TIMEOUT_MS = 600_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 600_000;
export const DEFAULT_POOL_SIZE = 2;
export const DEFAULT_API_PATH = "/v1";
export const DEFAULT_SOCKET_PATH = "/var/run/llm.sock";

const SENSITIVE_HEADER_RE = /(authorization|token|key)/i;

/**
 * Resolve the config file path.
 * Honors MAGPIE_PORTAL_CONFIG (or legacy MAGPIE_BRIDGE_CONFIG) if set;
 * otherwise defaults to ~/.config/magpie/portal.json (falling back to bridge.json if only that exists).
 * @param {string} [overridePath]
 * @returns {string}
 */
export function getConfigPath(overridePath) {
  if (overridePath) return resolve(overridePath);
  const envPath = process.env.MAGPIE_PORTAL_CONFIG || process.env.MAGPIE_BRIDGE_CONFIG;
  if (envPath && envPath.trim()) {
    return resolve(expandTilde(envPath.trim()));
  }
  const baseConfigDir =
    process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.trim()
      ? join(resolve(expandTilde(process.env.XDG_CONFIG_HOME.trim())), "magpie")
      : join(homedir(), ".config", "magpie");
  const primary = join(baseConfigDir, "portal.json");
  const legacy = join(baseConfigDir, "bridge.json");
  if (!existsSync(primary) && existsSync(legacy)) {
    return legacy;
  }
  return primary;
}

/**
 * Expand a leading ~ to the user's home directory.
 * @param {string} filePath
 * @returns {string}
 */
export function expandTilde(filePath) {
  if (!filePath || typeof filePath !== "string") return "";
  if (filePath === "~") return homedir();
  if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
    return join(homedir(), filePath.slice(2));
  }
  return filePath;
}

/**
 * Create an empty default bridge config.
 */
export function createEmptyConfig() {
  return {
    idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
    defaultEnv: "",
    environments: {},
  };
}

/**
 * Create a new default environment configuration object.
 * @param {string} [type="k8s-unix-socket"]
 */
export function createDefaultEnvironment(type = "k8s-unix-socket") {
  return {
    enabled: true,
    type,
    ssh: {
      host: "",
      port: 22,
      identityFile: "",
      jump: "",
    },
    k8s: {
      namespace: "llm",
      podSelector: "app=sidecar",
      container: "",
      kubeconfig: "",
    },
    socketPath: DEFAULT_SOCKET_PATH,
    apiPath: DEFAULT_API_PATH,
    poolSize: DEFAULT_POOL_SIZE,
    requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    headers: {},
    models: [],
  };
}

/**
 * Normalize an environment object to match the canonical schema.
 * @param {Record<string, any>} raw
 */
export function normalizeEnvironment(raw = {}) {
  const ssh = raw.ssh && typeof raw.ssh === "object" ? raw.ssh : {};
  const k8s = raw.k8s && typeof raw.k8s === "object" ? raw.k8s : {};

  const portNum = Number(ssh.port);
  const poolNum = Number(raw.poolSize);
  const reqTimeoutNum = Number(raw.requestTimeoutMs);

  let apiPath = typeof raw.apiPath === "string" ? raw.apiPath.trim() : DEFAULT_API_PATH;
  if (apiPath && !apiPath.startsWith("/")) {
    apiPath = "/" + apiPath;
  }
  if (apiPath.length > 1 && apiPath.endsWith("/")) {
    apiPath = apiPath.replace(/\/+$/, "");
  }

  const headers = {};
  if (raw.headers && typeof raw.headers === "object" && !Array.isArray(raw.headers)) {
    for (const [k, v] of Object.entries(raw.headers)) {
      const key = String(k).trim();
      if (key) headers[key] = v == null ? "" : String(v);
    }
  }

  const models = [];
  if (Array.isArray(raw.models)) {
    for (const m of raw.models) {
      const s = String(m || "").trim();
      if (s && !models.includes(s)) models.push(s);
    }
  } else if (typeof raw.models === "string" && raw.models.trim()) {
    for (const part of raw.models.split(/[\n,]+/)) {
      const s = part.trim();
      if (s && !models.includes(s)) models.push(s);
    }
  }

  return {
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : true,
    type: typeof raw.type === "string" && raw.type.trim() ? raw.type.trim() : "k8s-unix-socket",
    ssh: {
      host: typeof ssh.host === "string" ? ssh.host.trim() : "",
      port: Number.isFinite(portNum) && portNum > 0 ? Math.trunc(portNum) : 22,
      identityFile: typeof ssh.identityFile === "string" ? ssh.identityFile.trim() : "",
      jump: typeof ssh.jump === "string" ? ssh.jump.trim() : "",
    },
    k8s: {
      namespace: typeof k8s.namespace === "string" ? k8s.namespace.trim() : "",
      podSelector: typeof k8s.podSelector === "string" ? k8s.podSelector.trim() : "",
      container: typeof k8s.container === "string" ? k8s.container.trim() : "",
      kubeconfig: typeof k8s.kubeconfig === "string" ? k8s.kubeconfig.trim() : "",
    },
    socketPath: typeof raw.socketPath === "string" ? raw.socketPath.trim() : DEFAULT_SOCKET_PATH,
    apiPath,
    poolSize: Number.isFinite(poolNum) && poolNum >= 1 ? Math.trunc(poolNum) : DEFAULT_POOL_SIZE,
    requestTimeoutMs:
      Number.isFinite(reqTimeoutNum) && reqTimeoutNum >= 1000
        ? Math.trunc(reqTimeoutNum)
        : DEFAULT_REQUEST_TIMEOUT_MS,
    headers,
    models,
  };
}

/**
 * Normalize a full bridge config object.
 * @param {Record<string, any>} raw
 */
export function normalizeConfig(raw = {}) {
  const idleNum = Number(raw.idleTimeoutMs);
  const idleTimeoutMs =
    Number.isFinite(idleNum) && idleNum >= 1000 ? Math.trunc(idleNum) : DEFAULT_IDLE_TIMEOUT_MS;

  const environments = {};
  if (raw.environments && typeof raw.environments === "object" && !Array.isArray(raw.environments)) {
    for (const [envId, envVal] of Object.entries(raw.environments)) {
      const id = String(envId).trim();
      if (!id || !envVal || typeof envVal !== "object") continue;
      environments[id] = normalizeEnvironment(envVal);
    }
  }

  let defaultEnv = typeof raw.defaultEnv === "string" ? raw.defaultEnv.trim() : "";
  if (defaultEnv && !environments[defaultEnv]) {
    defaultEnv = "";
  }
  if (!defaultEnv) {
    const firstEnabled = Object.entries(environments).find(([, e]) => e.enabled)?.[0];
    const firstAny = Object.keys(environments)[0] || "";
    defaultEnv = firstEnabled || firstAny;
  }

  return {
    idleTimeoutMs,
    defaultEnv,
    environments,
  };
}

/**
 * Validate a single environment configuration.
 * @param {string} envId
 * @param {Record<string, any>} env
 * @returns {{ valid: boolean, errors: string[], warnings: string[], pendingFields: string[] }}
 */
export function validateEnvironment(envId, env) {
  const errors = [];
  const warnings = [];
  const pendingFields = [];

  if (!envId || !/^[a-zA-Z0-9._-]+$/.test(envId)) {
    errors.push(`环境 ID "${envId}" 格式不合法，仅允许字母、数字、点、下划线和连字符。`);
  }
  if (!env || typeof env !== "object") {
    errors.push(`环境 "${envId}" 配置必须是对象。`);
    return { valid: false, errors, warnings, pendingFields };
  }

  if (!env.type || typeof env.type !== "string") {
    errors.push(`环境 "${envId}" 缺少传输类型 (type)。`);
  }

  if (env.type === "k8s-unix-socket") {
    const ssh = env.ssh || {};
    const k8s = env.k8s || {};

    if (!ssh.host || !String(ssh.host).trim()) {
      pendingFields.push("ssh.host");
      if (env.enabled) {
        errors.push(`环境 "${envId}" 缺少 SSH 主机地址 (ssh.host)，例如 root@10.176.225.12。`);
      } else {
        warnings.push(`环境 "${envId}" 尚未填写 SSH 主机地址 (ssh.host)。`);
      }
    }
    const port = Number(ssh.port ?? 22);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      errors.push(`环境 "${envId}" 的 SSH 端口 (ssh.port) 必须是 1~65535 之间的整数。`);
    }

    if (!k8s.namespace || !String(k8s.namespace).trim()) {
      pendingFields.push("k8s.namespace");
      if (env.enabled) {
        errors.push(`环境 "${envId}" 缺少 K8s 命名空间 (k8s.namespace)。`);
      }
    }
    if (!k8s.podSelector || !String(k8s.podSelector).trim()) {
      pendingFields.push("k8s.podSelector");
      if (env.enabled) {
        errors.push(`环境 "${envId}" 缺少 Pod 标签选择器 (k8s.podSelector)，例如 app=sidecar。`);
      }
    }
    if (!env.socketPath || !String(env.socketPath).trim()) {
      pendingFields.push("socketPath");
      if (env.enabled) {
        errors.push(`环境 "${envId}" 缺少 Unix Socket 路径 (socketPath)。`);
      }
    }
  }

  const poolSize = Number(env.poolSize ?? DEFAULT_POOL_SIZE);
  if (!Number.isInteger(poolSize) || poolSize < 1 || poolSize > 32) {
    errors.push(`环境 "${envId}" 的连接池大小 (poolSize) 必须是 1~32 之间的整数。`);
  }

  const requestTimeoutMs = Number(env.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs < 1000) {
    errors.push(`环境 "${envId}" 的请求超时 (requestTimeoutMs) 必须 >= 1000 毫秒。`);
  }

  if (!Array.isArray(env.models) || env.models.length === 0) {
    pendingFields.push("models");
    warnings.push(`环境 "${envId}" 尚未配置任何模型 (models)，Magpie 中将不会显示该环境的模型。`);
  }

  if (env.headers && (typeof env.headers !== "object" || Array.isArray(env.headers))) {
    errors.push(`环境 "${envId}" 的 headers 必须是键值对对象。`);
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    pendingFields,
  };
}

/**
 * Validate a complete bridge config.
 * @param {Record<string, any>} config
 * @returns {{ valid: boolean, errors: string[], warnings: string[], pendingByEnv: Record<string, string[]> }}
 */
export function validateConfig(config) {
  const errors = [];
  const warnings = [];
  const pendingByEnv = {};

  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return {
      valid: false,
      errors: ["配置文件顶层必须是 JSON 对象。"],
      warnings: [],
      pendingByEnv: {},
    };
  }

  const idleTimeoutMs = Number(config.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 1000) {
    errors.push("idleTimeoutMs 必须是 >= 1000 的数字（毫秒）。");
  }

  if (!config.environments || typeof config.environments !== "object" || Array.isArray(config.environments)) {
    errors.push("environments 必须是环境映射对象。");
    return { valid: false, errors, warnings, pendingByEnv };
  }

  if (config.defaultEnv && !config.environments[config.defaultEnv]) {
    warnings.push(`默认环境 "${config.defaultEnv}" 不在 environments 列表中，已自动重置。`);
  }

  for (const [envId, env] of Object.entries(config.environments)) {
    const res = validateEnvironment(envId, env);
    errors.push(...res.errors);
    warnings.push(...res.warnings);
    if (res.pendingFields.length > 0) {
      pendingByEnv[envId] = res.pendingFields;
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    pendingByEnv,
  };
}

/**
 * Check if a raw parsed JSON object looks like a legacy remote-config.json.
 * @param {Record<string, any>} obj
 */
export function isLegacyRemoteConfig(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  if (obj.environments && typeof obj.environments === "object") return false;
  return (
    "k8sNamespace" in obj ||
    "k8sPodSelector" in obj ||
    "localPort" in obj ||
    ("socketPath" in obj && !("k8s" in obj) && !("ssh" in obj))
  );
}

/**
 * Convert legacy remote-config.json to a normalized environment entry plus pending fields.
 * @param {Record<string, any>} legacy
 * @param {string} [suggestedName]
 */
export function convertLegacyRemoteConfig(legacy, suggestedName = "imported-env") {
  const models = [];
  if (Array.isArray(legacy.models)) {
    for (const m of legacy.models) {
      const s = String(m || "").trim();
      if (s && !models.includes(s)) models.push(s);
    }
  } else if (typeof legacy.model === "string" && legacy.model.trim()) {
    models.push(legacy.model.trim());
  }

  const rawEnv = {
    enabled: true,
    type: "k8s-unix-socket",
    ssh: {
      host: typeof legacy.sshHost === "string" ? legacy.sshHost.trim() : "",
      port: legacy.sshPort ?? 22,
      identityFile: typeof legacy.sshIdentityFile === "string" ? legacy.sshIdentityFile.trim() : "",
      jump: typeof legacy.sshJump === "string" ? legacy.sshJump.trim() : "",
    },
    k8s: {
      namespace: typeof legacy.k8sNamespace === "string" ? legacy.k8sNamespace.trim() : "llm",
      podSelector: typeof legacy.k8sPodSelector === "string" ? legacy.k8sPodSelector.trim() : "app=sidecar",
      container: typeof legacy.k8sContainer === "string" ? legacy.k8sContainer.trim() : "",
      kubeconfig: typeof legacy.kubeconfig === "string" ? legacy.kubeconfig.trim() : "",
    },
    socketPath: typeof legacy.socketPath === "string" ? legacy.socketPath.trim() : DEFAULT_SOCKET_PATH,
    apiPath: typeof legacy.apiPath === "string" ? legacy.apiPath.trim() : DEFAULT_API_PATH,
    poolSize: legacy.poolSize ?? DEFAULT_POOL_SIZE,
    requestTimeoutMs: legacy.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    headers: legacy.headers && typeof legacy.headers === "object" ? legacy.headers : {},
    models,
  };

  const env = normalizeEnvironment(rawEnv);
  const envId = sanitizeEnvId(legacy.name || legacy.envName || suggestedName || "imported-env");
  const pendingFields = [];
  if (!env.ssh.host) pendingFields.push("ssh.host");
  if (!env.k8s.namespace) pendingFields.push("k8s.namespace");
  if (!env.k8s.podSelector) pendingFields.push("k8s.podSelector");
  if (!env.socketPath) pendingFields.push("socketPath");
  if (env.models.length === 0) pendingFields.push("models");

  return {
    envId,
    env,
    pendingFields,
  };
}

/**
 * Sanitize an arbitrary string into a valid environment ID.
 * @param {string} raw
 */
export function sanitizeEnvId(raw) {
  const cleaned = String(raw || "")
    .trim()
    .replace(/\.json$/i, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "imported-env";
}

/**
 * Parse an import payload (string or object) into normalized environments.
 * Supports:
 *   1. Standard bridge.json ({ environments: { ... }, defaultEnv?, idleTimeoutMs? })
 *   2. Legacy remote-config.json ({ k8sNamespace, k8sPodSelector, socketPath, apiPath, poolSize, ... })
 *   3. Single modern environment object ({ type: "k8s-unix-socket", ssh: ..., k8s: ... })
 *
 * @param {string | Record<string, any>} input
 * @param {{ fileName?: string }} [opts]
 */
export function parseImportPayload(input, opts = {}) {
  let parsed;
  if (typeof input === "string") {
    try {
      const cleaned = input.replace(/^\uFEFF/, "").trim();
      parsed = JSON.parse(cleaned);
    } catch (err) {
      throw new Error(`JSON 解析失败：${err.message}`);
    }
  } else if (input && typeof input === "object") {
    parsed = input;
  } else {
    throw new Error("导入内容不能为空，请提供有效的 JSON 配置。");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("导入的 JSON 顶层必须是一个对象。");
  }

  // Case 1: Standard bridge.json
  if (parsed.environments && typeof parsed.environments === "object" && !Array.isArray(parsed.environments)) {
    const normalized = normalizeConfig(parsed);
    const pendingByEnv = {};
    for (const [envId, env] of Object.entries(normalized.environments)) {
      const check = validateEnvironment(envId, env);
      if (check.pendingFields.length > 0) {
        pendingByEnv[envId] = check.pendingFields;
      }
    }
    return {
      format: "portal-v1",
      formatLabel: "标准 portal.json / bridge.json",
      idleTimeoutMs: parsed.idleTimeoutMs !== undefined ? normalized.idleTimeoutMs : undefined,
      defaultEnv: parsed.defaultEnv || "",
      environments: normalized.environments,
      pendingByEnv,
    };
  }

  // Case 2: Legacy remote-config.json
  if (isLegacyRemoteConfig(parsed)) {
    const baseName = opts.fileName ? sanitizeEnvId(opts.fileName) : "legacy-tunnel";
    const suggested = baseName === "remote-config" ? "legacy-tunnel" : baseName;
    const { envId, env, pendingFields } = convertLegacyRemoteConfig(parsed, suggested);
    return {
      format: "legacy-remote-config",
      formatLabel: "旧版 remote-config.json（已自动转换）",
      idleTimeoutMs: undefined,
      defaultEnv: envId,
      environments: { [envId]: env },
      pendingByEnv: pendingFields.length > 0 ? { [envId]: pendingFields } : {},
    };
  }

  // Case 3: Single environment object
  if (parsed.type || parsed.ssh || parsed.k8s) {
    const envId = sanitizeEnvId(parsed.id || parsed.name || opts.fileName || "imported-env");
    const env = normalizeEnvironment(parsed);
    const check = validateEnvironment(envId, env);
    return {
      format: "single-env",
      formatLabel: "单环境配置对象",
      idleTimeoutMs: undefined,
      defaultEnv: envId,
      environments: { [envId]: env },
      pendingByEnv: check.pendingFields.length > 0 ? { [envId]: check.pendingFields } : {},
    };
  }

  throw new Error(
    "无法识别的配置格式：请提供标准 bridge.json（包含 environments 字段）或旧版 remote-config.json（包含 k8sNamespace / k8sPodSelector / socketPath）。"
  );
}

/**
 * Generate a non-colliding environment ID by appending -2, -3, ...
 * @param {string} baseId
 * @param {Set<string>} existingIds
 */
export function allocateUniqueEnvId(baseId, existingIds) {
  let n = 2;
  let candidate = `${baseId}-${n}`;
  while (existingIds.has(candidate)) {
    n += 1;
    candidate = `${baseId}-${n}`;
  }
  return candidate;
}

/**
 * Preview importing a payload into currentConfig without mutating anything.
 * @param {string | Record<string, any>} input
 * @param {ReturnType<typeof normalizeConfig>} currentConfig
 * @param {{ fileName?: string }} [opts]
 */
export function previewImport(input, currentConfig, opts = {}) {
  const parsed = parseImportPayload(input, opts);
  const existingIds = new Set(Object.keys(currentConfig.environments || {}));
  const conflicts = [];
  const items = [];

  for (const [envId, env] of Object.entries(parsed.environments)) {
    const hasConflict = existingIds.has(envId);
    if (hasConflict) conflicts.push(envId);
    items.push({
      envId,
      renamedId: hasConflict ? allocateUniqueEnvId(envId, existingIds) : envId,
      hasConflict,
      type: env.type,
      sshHost: env.ssh?.host || "",
      modelsCount: env.models?.length || 0,
      pendingFields: parsed.pendingByEnv[envId] || [],
    });
  }

  return {
    format: parsed.format,
    formatLabel: parsed.formatLabel,
    conflicts,
    items,
    pendingByEnv: parsed.pendingByEnv,
  };
}

/**
 * Merge imported payload into currentConfig using the chosen conflict strategy.
 * @param {ReturnType<typeof normalizeConfig>} currentConfig
 * @param {string | Record<string, any>} input
 * @param {{ conflictStrategy?: 'overwrite' | 'keep-both', fileName?: string }} [opts]
 */
export function mergeImportedConfig(currentConfig, input, opts = {}) {
  const strategy = opts.conflictStrategy === "keep-both" ? "keep-both" : "overwrite";
  const parsed = parseImportPayload(input, opts);

  const next = structuredClone(normalizeConfig(currentConfig));
  if (parsed.idleTimeoutMs !== undefined && Object.keys(next.environments).length === 0) {
    next.idleTimeoutMs = parsed.idleTimeoutMs;
  }

  const existingIds = new Set(Object.keys(next.environments));
  const importedEnvIds = [];
  const renamedMap = {};
  const pendingByEnv = {};

  for (const [origId, env] of Object.entries(parsed.environments)) {
    let targetId = origId;
    if (existingIds.has(origId) && strategy === "keep-both") {
      targetId = allocateUniqueEnvId(origId, existingIds);
      renamedMap[origId] = targetId;
    }
    existingIds.add(targetId);

    const copy = structuredClone(env);
    // If legacy or incomplete import has missing required fields like ssh.host, keep enabled=false or warn
    const pending = parsed.pendingByEnv[origId] || [];
    if (pending.length > 0) {
      pendingByEnv[targetId] = pending;
    }
    next.environments[targetId] = copy;
    importedEnvIds.push(targetId);
  }

  if (!next.defaultEnv && importedEnvIds.length > 0) {
    next.defaultEnv = importedEnvIds[0];
  }

  return {
    config: normalizeConfig(next),
    format: parsed.format,
    formatLabel: parsed.formatLabel,
    importedEnvIds,
    renamedMap,
    pendingByEnv,
  };
}

/**
 * Sanitize a single environment for safe sharing / export.
 * Removes ssh.identityFile and headers containing authorization/token/key (case-insensitive).
 * @param {Record<string, any>} env
 */
export function sanitizeEnvironmentForExport(env) {
  const copy = structuredClone(normalizeEnvironment(env));
  const stripped = [];

  if (copy.ssh?.identityFile) {
    copy.ssh.identityFile = "";
    stripped.push("ssh.identityFile");
  }

  if (copy.headers && typeof copy.headers === "object") {
    const safeHeaders = {};
    for (const [k, v] of Object.entries(copy.headers)) {
      if (SENSITIVE_HEADER_RE.test(k)) {
        stripped.push(`headers.${k}`);
      } else {
        safeHeaders[k] = v;
      }
    }
    copy.headers = safeHeaders;
  }

  return { env: copy, stripped };
}

/**
 * Export one or all environments as a bridge.json payload, sanitized by default.
 * @param {ReturnType<typeof normalizeConfig>} config
 * @param {{ envIds?: string[], sanitize?: boolean }} [opts]
 */
export function exportConfig(config, opts = {}) {
  const normalized = normalizeConfig(config);
  const sanitize = opts.sanitize !== false;
  const targetIds =
    Array.isArray(opts.envIds) && opts.envIds.length > 0
      ? opts.envIds.filter((id) => Boolean(normalized.environments[id]))
      : Object.keys(normalized.environments);

  const environments = {};
  const strippedByEnv = {};

  for (const envId of targetIds) {
    const env = normalized.environments[envId];
    if (sanitize) {
      const { env: cleanEnv, stripped } = sanitizeEnvironmentForExport(env);
      environments[envId] = cleanEnv;
      if (stripped.length > 0) strippedByEnv[envId] = stripped;
    } else {
      environments[envId] = structuredClone(env);
    }
  }

  const defaultEnv = environments[normalized.defaultEnv]
    ? normalized.defaultEnv
    : targetIds[0] || "";

  return {
    data: {
      idleTimeoutMs: normalized.idleTimeoutMs,
      defaultEnv,
      environments,
    },
    sanitized: sanitize,
    strippedByEnv,
  };
}

/**
 * Compute a stable string hash of an environment configuration for diffing on hot-reload.
 * @param {Record<string, any>} env
 */
export function environmentFingerprint(env) {
  return JSON.stringify(normalizeEnvironment(env));
}

/**
 * Diff two normalized configs to find added, modified, and removed environment IDs.
 */
export function diffConfigs(prevConfig, nextConfig) {
  const prevEnvs = prevConfig?.environments || {};
  const nextEnvs = nextConfig?.environments || {};
  const addedEnvs = [];
  const modifiedEnvs = [];
  const removedEnvs = [];

  for (const envId of Object.keys(nextEnvs)) {
    if (!(envId in prevEnvs)) {
      addedEnvs.push(envId);
    } else if (environmentFingerprint(prevEnvs[envId]) !== environmentFingerprint(nextEnvs[envId])) {
      modifiedEnvs.push(envId);
    }
  }

  for (const envId of Object.keys(prevEnvs)) {
    if (!(envId in nextEnvs)) {
      removedEnvs.push(envId);
    }
  }

  return { addedEnvs, modifiedEnvs, removedEnvs };
}

/**
 * Load config synchronously from disk. Returns empty default config if file does not exist.
 * @param {string} [filePath]
 */
export function loadConfigFile(filePath) {
  const target = getConfigPath(filePath);
  if (!existsSync(target)) {
    return createEmptyConfig();
  }
  const raw = readFileSync(target, "utf-8");
  const parsed = JSON.parse(raw);
  return normalizeConfig(parsed);
}

/**
 * Save config atomically to disk.
 * @param {Record<string, any>} config
 * @param {string} [filePath]
 */
export function saveConfigFile(config, filePath) {
  const target = getConfigPath(filePath);
  const normalized = normalizeConfig(config);
  const dir = dirname(target);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const content = JSON.stringify(normalized, null, 2) + "\n";
  const tmpPath = `${target}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmpPath, content, "utf-8");
  try {
    renameSync(tmpPath, target);
  } catch {
    // Fallback for Windows file locking edge cases
    writeFileSync(target, content, "utf-8");
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
  }
  return normalized;
}

/**
 * Hot-reloading ConfigStore that watches file mtime/size on demand and emits change diffs.
 */
export class ConfigStore {
  /**
   * @param {string} [configPath]
   */
  constructor(configPath) {
    this.configPath = getConfigPath(configPath);
    /** @type {ReturnType<typeof normalizeConfig>} */
    this._config = createEmptyConfig();
    /** @type {number | null} */
    this._lastMtimeMs = null;
    /** @type {number | null} */
    this._lastSize = null;
    /** @type {string | null} */
    this._lastRaw = null;
    /** @type {string | null} */
    this._lastError = null;
    /** @type {Set<(event: { config: any, addedEnvs: string[], modifiedEnvs: string[], removedEnvs: string[] }) => void>} */
    this._listeners = new Set();

    // Perform initial load if file already exists (never throw on corrupted JSON at startup)
    this.reloadIfChanged({ throwOnError: false });
  }

  getLastError() {
    return this._lastError;
  }

  getPath() {
    return this.configPath;
  }

  getConfig() {
    return this._config;
  }

  /**
   * Subscribe to config change events (triggered on disk hot-reload or explicit save).
   * @param {(event: { config: any, addedEnvs: string[], modifiedEnvs: string[], removedEnvs: string[] }) => void} listener
   */
  onChange(listener) {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _notify(diff) {
    if (
      diff.addedEnvs.length === 0 &&
      diff.modifiedEnvs.length === 0 &&
      diff.removedEnvs.length === 0
    ) {
      return;
    }
    for (const listener of this._listeners) {
      try {
        listener({ config: this._config, ...diff });
      } catch (err) {
        console.error(`[magpie-portal] Config change listener error: ${err.message}`);
      }
    }
  }

  /**
   * Check config file mtime/size and reload if changed.
   * Safe to call on every request.
   * @param {{ throwOnError?: boolean }} [opts]
   */
  reloadIfChanged(opts = {}) {
    const throwOnError = opts.throwOnError === true;
    if (!existsSync(this.configPath)) {
      this._lastError = null;
      if (this._lastMtimeMs !== null) {
        const prev = this._config;
        this._config = createEmptyConfig();
        this._lastMtimeMs = null;
        this._lastSize = null;
        this._lastRaw = null;
        const diff = diffConfigs(prev, this._config);
        this._notify(diff);
        return { config: this._config, changed: true, ...diff };
      }
      return {
        config: this._config,
        changed: false,
        addedEnvs: [],
        modifiedEnvs: [],
        removedEnvs: [],
      };
    }

    let st;
    try {
      st = statSync(this.configPath);
    } catch {
      return {
        config: this._config,
        changed: false,
        addedEnvs: [],
        modifiedEnvs: [],
        removedEnvs: [],
      };
    }

    if (this._lastMtimeMs === st.mtimeMs && this._lastSize === st.size) {
      return {
        config: this._config,
        changed: false,
        addedEnvs: [],
        modifiedEnvs: [],
        removedEnvs: [],
      };
    }

    const raw = readFileSync(this.configPath, "utf-8");
    if (this._lastRaw === raw) {
      this._lastMtimeMs = st.mtimeMs;
      this._lastSize = st.size;
      return {
        config: this._config,
        changed: false,
        addedEnvs: [],
        modifiedEnvs: [],
        removedEnvs: [],
      };
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      this._lastError = `配置文件 JSON 解析失败 (${this.configPath})：${err.message}`;
      this._lastMtimeMs = st.mtimeMs;
      this._lastSize = st.size;
      this._lastRaw = raw;
      console.error(`[magpie-portal] ${this._lastError}`);
      if (throwOnError) throw new Error(this._lastError);
      return {
        config: this._config,
        changed: false,
        error: this._lastError,
        addedEnvs: [],
        modifiedEnvs: [],
        removedEnvs: [],
      };
    }

    const next = normalizeConfig(parsed);
    const prev = this._config;
    this._config = next;
    this._lastMtimeMs = st.mtimeMs;
    this._lastSize = st.size;
    this._lastRaw = raw;
    this._lastError = null;

    const diff = diffConfigs(prev, next);
    this._notify(diff);
    return { config: this._config, changed: true, ...diff };
  }

  /**
   * Save a new config to disk and emit diff notifications immediately.
   * @param {Record<string, any>} nextConfig
   */
  save(nextConfig) {
    const prev = this._config;
    const saved = saveConfigFile(nextConfig, this.configPath);
    const st = statSync(this.configPath);
    this._config = saved;
    this._lastMtimeMs = st.mtimeMs;
    this._lastSize = st.size;
    this._lastRaw = readFileSync(this.configPath, "utf-8");
    this._lastError = null;

    const diff = diffConfigs(prev, saved);
    this._notify(diff);
    return { config: saved, ...diff };
  }
}
