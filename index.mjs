// index.mjs — Magpie / OpenCode Provider Plugin entry point (magpie-portal)
// NOTE: Only plugin function(s) are exported at top-level; all internal helpers live under `_internal`
// because Magpie & OpenCode 1.x hosts invoke every exported function as a plugin.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigStore } from "./config.mjs";
import { PoolManager } from "./pool-manager.mjs";
import { startConfigServer } from "./ui/config-server.mjs";
// Register built-in transports
import "./transports/k8s-unix-socket.mjs";

const PROVIDER_ID = "magpie-portal";
const PROVIDER_NAME = "Magpie Portal (内网模型)";
const VIRTUAL_BASE_URL = "http://magpie-portal.local/v1";
const PLACEHOLDER_API_KEY = "magpie-portal-local";
const PLACEHOLDER_AUTH_HEADER = `Bearer ${PLACEHOLDER_API_KEY}`;
const TEN_YEARS_MS = 10 * 365 * 24 * 60 * 60 * 1000;
const SIGN_IN_TIMEOUT_MS = 9.5 * 60 * 1000; // slightly under Magpie's 10m hard timeout

const FELL_BACK = Symbol.for("magpie.fellBack");
const FELL_BACK_WHY = Symbol.for("magpie.fellBackWhy");

function loadIconDataUri() {
  try {
    const dir = dirname(fileURLToPath(import.meta.url));
    const iconPath = join(dir, "assets", "icon.svg");
    if (!existsSync(iconPath)) return undefined;
    const svg = readFileSync(iconPath, "utf-8");
    return `data:image/svg+xml;base64,${Buffer.from(svg, "utf-8").toString("base64")}`;
  } catch {
    return undefined;
  }
}

const PROVIDER_ICON = loadIconDataUri();

/**
 * Build an OpenAI-compatible error Response with clear Chinese troubleshooting guidance.
 *
 * @param {number} status
 * @param {string} message
 * @param {string} [type="magpie_portal_error"]
 * @param {string} [code]
 * @returns {Response}
 */
function buildOpenAIErrorResponse(status, message, type = "magpie_portal_error", code) {
  const payload = {
    error: {
      message,
      type,
      ...(code ? { code } : {}),
    },
  };
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

/**
 * Format an arbitrary thrown error into an actionable OpenAI-format Response with Chinese hints.
 * @param {any} err
 * @returns {Response}
 */
function formatErrorToResponse(err) {
  const code = err?.code || "";
  const rawMsg = err?.message || String(err);

  if (err?.name === "AbortError" || code === "ABORT_ERR") {
    return buildOpenAIErrorResponse(499, `${rawMsg}（客户端主动取消了请求）。`, "request_aborted", "ABORT_ERR");
  }
  if (code === "ENV_NOT_FOUND" || code === "MODEL_ROUTE_ERROR" || code === "INVALID_REQUEST") {
    return buildOpenAIErrorResponse(400, rawMsg, "invalid_request_error", code);
  }
  if (code === "ENV_DISABLED") {
    return buildOpenAIErrorResponse(403, rawMsg, "env_disabled_error", code);
  }
  if (code === "SSH_AUTH_FAILED") {
    return buildOpenAIErrorResponse(
      502,
      `${rawMsg}\n排查建议：请在 Magpie 中重新点击「连接 / 配置 Magpie Portal」打开可视化配置页，按 SSH 免密引导配置公钥并完成连通性测试。`,
      "ssh_auth_error",
      code
    );
  }
  if (code === "K8S_POD_NOT_FOUND") {
    return buildOpenAIErrorResponse(
      502,
      `${rawMsg}\n排查建议：${err.hint || "请检查 K8s namespace、podSelector 以及目标 Pod 是否处于 Running 状态。"}`,
      "k8s_pod_error",
      code
    );
  }
  if (code === "REQUEST_TIMEOUT" || code === "POOL_READY_TIMEOUT") {
    return buildOpenAIErrorResponse(
      504,
      `${rawMsg}\n排查建议：请检查模型服务负载是否过高，或在配置页的高级选项中适当调大 requestTimeoutMs。`,
      "timeout_error",
      code
    );
  }
  if (code === "CURL_FAILED") {
    return buildOpenAIErrorResponse(
      502,
      `${rawMsg}\n排查建议：请在配置页点击「测试连接」，核对 Pod 内 Unix Socket 路径与 apiPath 是否正确。`,
      "upstream_error",
      code
    );
  }
  return buildOpenAIErrorResponse(
    502,
    `Magpie Portal 请求转发失败：${rawMsg}\n排查建议：请打开 Magpie Portal 配置页执行「测试连接」定位 SSH / K8s / 模型服务状态。`,
    "proxy_error",
    code || "PROXY_ERROR"
  );
}

/**
 * Return list of enabled environments as [envId, envConfig] entries.
 * @param {Record<string, any>} config
 */
function getEnabledEnvironments(config) {
  const envs = config?.environments || {};
  return Object.entries(envs).filter(([, env]) => env && env.enabled === true);
}

/**
 * Collect model descriptors for all enabled environments:
 * - Primary ID: `<envId>/<model>`
 * - When exactly 1 environment is enabled, also includes unprefixed `<model>`
 */
function collectModelEntries(config) {
  const enabledEnvs = getEnabledEnvironments(config);
  const singleEnv = enabledEnvs.length === 1;
  const seen = new Set();
  const list = [];

  for (const [envId, env] of enabledEnvs) {
    const modelList = Array.isArray(env.models) ? env.models : [];
    for (const modelName of modelList) {
      const cleanName = String(modelName || "").trim();
      if (!cleanName) continue;

      const prefixedId = `${envId}/${cleanName}`;
      if (!seen.has(prefixedId)) {
        seen.add(prefixedId);
        list.push({ id: prefixedId, name: `${cleanName} (${envId})`, envId, realModel: cleanName });
      }

      if (singleEnv && !seen.has(cleanName)) {
        seen.add(cleanName);
        list.push({ id: cleanName, name: `${cleanName} (${envId} · 默认)`, envId, realModel: cleanName });
      }
    }
  }
  return list;
}

/**
 * Build config-form models dictionary for `hooks.config(cfg)`.
 * @param {Record<string, any>} config
 */
function buildProviderModels(config) {
  const models = {};
  for (const m of collectModelEntries(config)) {
    models[m.id] = {
      id: m.id,
      name: m.name,
      attachment: false,
      reasoning: true,
      tool_call: true,
      temperature: true,
      modalities: {
        input: ["text"],
        output: ["text"],
      },
      limit: {
        context: 128000,
        output: 16384,
      },
    };
  }
  return models;
}

/**
 * Build OpenCode/Magpie runtime-form models dictionary for `hooks.provider.models()`.
 * Matches Magpie host's `rowOf()` / OpenCode 1.x internal Model schema.
 * @param {Record<string, any>} config
 */
function buildRuntimeModels(config) {
  const models = {};
  for (const m of collectModelEntries(config)) {
    models[m.id] = {
      id: m.id,
      providerID: PROVIDER_ID,
      name: m.name,
      api: {
        id: m.id,
        url: VIRTUAL_BASE_URL,
        npm: "@ai-sdk/openai-compatible",
      },
      status: "active",
      headers: {},
      options: {},
      cost: {
        input: 0,
        output: 0,
        cache: { read: 0, write: 0 },
      },
      limit: {
        context: 128000,
        output: 16384,
      },
      capabilities: {
        temperature: true,
        reasoning: true,
        attachment: false,
        toolcall: true,
        input: { text: true, image: false, audio: false, video: false, pdf: false },
        output: { text: true, image: false, audio: false, video: false, pdf: false },
        interleaved: false,
      },
      release_date: "",
      variants: {},
    };
  }
  return models;
}

/**
 * Resolve a requested model name (e.g. "nce-dev/qwen3.6-27b" or "qwen3.6-27b")
 * to its target environment and real upstream model name.
 *
 * @param {string} requestedModel
 * @param {Record<string, any>} config
 * @returns {{ envId: string, envConfig: Record<string, any>, realModelName: string }}
 */
function resolveModelRoute(requestedModel, config) {
  const modelStr = String(requestedModel || "").trim();
  const allEnvs = config?.environments || {};
  const enabledEnvs = getEnabledEnvironments(config);

  if (enabledEnvs.length === 0) {
    const err = new Error(
      "当前没有任何已启用的内网模型环境。请在 Magpie 中连接「Magpie Portal」打开配置页，新增或启用环境并保存。"
    );
    err.code = "ENV_NOT_FOUND";
    throw err;
  }

  if (!modelStr) {
    const err = new Error("请求体缺少 model 字段，无法路由到目标环境。");
    err.code = "INVALID_REQUEST";
    throw err;
  }

  // Strip optional provider prefix if a caller passes "magpie-portal/<envId>/<model>"
  const withoutProvider = modelStr.startsWith(`${PROVIDER_ID}/`)
    ? modelStr.slice(PROVIDER_ID.length + 1)
    : modelStr;

  const slashIdx = withoutProvider.indexOf("/");
  if (slashIdx > 0) {
    const candidateEnvId = withoutProvider.slice(0, slashIdx);
    const realModelName = withoutProvider.slice(slashIdx + 1);
    if (candidateEnvId in allEnvs) {
      const envConfig = allEnvs[candidateEnvId];
      if (!envConfig.enabled) {
        const err = new Error(
          `环境 "${candidateEnvId}" 当前处于禁用状态，无法调用模型 "${realModelName}"。请在 Magpie Portal 配置页启用该环境。`
        );
        err.code = "ENV_DISABLED";
        throw err;
      }
      if (!realModelName) {
        const err = new Error(`模型名称 "${modelStr}" 缺少具体模型名，正确格式为 <环境ID>/<模型名>。`);
        err.code = "MODEL_ROUTE_ERROR";
        throw err;
      }
      return { envId: candidateEnvId, envConfig, realModelName };
    }
  }

  // Unprefixed model call: supported when exactly 1 environment is enabled
  if (enabledEnvs.length === 1) {
    const [envId, envConfig] = enabledEnvs[0];
    return { envId, envConfig, realModelName: withoutProvider };
  }

  // If multiple environments are enabled, check if defaultEnv explicitly defines this model
  const defaultEnvId = config.defaultEnv;
  if (defaultEnvId && allEnvs[defaultEnvId]?.enabled) {
    const defaultEnv = allEnvs[defaultEnvId];
    if (Array.isArray(defaultEnv.models) && defaultEnv.models.includes(withoutProvider)) {
      return { envId: defaultEnvId, envConfig: defaultEnv, realModelName: withoutProvider };
    }
  }

  const enabledNames = enabledEnvs.map(([id]) => id).join("、");
  const err = new Error(
    `无法确定模型 "${modelStr}" 所属环境。当前已启用多个环境（${enabledNames}），请使用 "<环境ID>/<模型名>" 格式调用，例如 "${enabledEnvs[0][0]}/${enabledEnvs[0][1].models?.[0] || "your-model"}"。`
  );
  err.code = "MODEL_ROUTE_ERROR";
  throw err;
}

/**
 * Normalize headers from Headers | Array | plain object into a plain object.
 * @param {HeadersInit | undefined} rawHeaders
 */
function normalizeHeadersObject(rawHeaders) {
  const out = {};
  if (!rawHeaders) return out;
  if (rawHeaders instanceof Headers) {
    rawHeaders.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(rawHeaders)) {
    for (const [k, v] of rawHeaders) {
      out[k] = v;
    }
    return out;
  }
  if (typeof rawHeaders === "object") {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (v !== undefined) out[k] = String(v);
    }
  }
  return out;
}

/**
 * Strip placeholder Authorization header and Magpie internal headers before forwarding upstream.
 * Returns { cleanHeaders, envOverrideHeader }.
 */
function sanitizeIncomingHeaders(reqHeaders) {
  const cleanHeaders = {};
  let envOverrideHeader = "";
  for (const [k, v] of Object.entries(reqHeaders || {})) {
    const lower = k.toLowerCase();
    if (lower === "x-magpie-env") {
      envOverrideHeader = String(v || "").trim();
      continue;
    }
    if (lower.startsWith("x-magpie-")) {
      continue;
    }
    if (lower === "authorization" && String(v || "").trim() === PLACEHOLDER_AUTH_HEADER) {
      continue;
    }
    cleanHeaders[k] = v;
  }
  return { cleanHeaders, envOverrideHeader };
}

/**
 * Wrap upstream 401 responses with `x-magpie-sign-in: kept` so an individual environment's
 * upstream auth error does not mark the whole magpie-portal plugin account as signed out.
 * @param {Response} resp
 */
function preserveSignInOn401(resp) {
  if (resp.status !== 401) return resp;
  const headers = new Headers(resp.headers);
  if (!headers.has("x-magpie-sign-in")) {
    headers.set("x-magpie-sign-in", "kept");
  }
  return new Response(resp.body, {
    status: resp.status,
    statusText: resp.statusText,
    headers,
  });
}

/**
 * Create the custom Fetch function injected into Magpie / OpenCode's OpenAI-compatible provider.
 *
 * @param {{ configStore: ConfigStore, poolManager: PoolManager }} deps
 */
function createPortalFetch({ configStore, poolManager }) {
  return async function portalFetch(input, init = {}) {
    const signal = init.signal || (typeof input === "object" && "signal" in input ? input.signal : undefined);

    try {
      // Hot-reload config on every request (mtime/size check is sub-millisecond)
      configStore.reloadIfChanged({ throwOnError: false });
      const config = configStore.getConfig();

      const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsedUrl = new URL(requestUrl, VIRTUAL_BASE_URL);
      const method = (init.method || (typeof input === "object" && "method" in input ? input.method : "GET") || "GET").toUpperCase();

      // Merge headers from Request object and init, then strip internal/placeholder headers
      const rawHeaders = {
        ...(typeof input === "object" && "headers" in input ? normalizeHeadersObject(input.headers) : {}),
        ...normalizeHeadersObject(init.headers),
      };
      const { cleanHeaders, envOverrideHeader } = sanitizeIncomingHeaders(rawHeaders);

      // Handle GET /models locally unless explicitly routed to a specific env via ?env=<envId>
      const pathOnly = parsedUrl.pathname;
      if (method === "GET" && (pathOnly === "/models" || pathOnly === "/v1/models")) {
        const targetEnvQuery = parsedUrl.searchParams.get("env");
        if (targetEnvQuery) {
          const envConfig = config.environments?.[targetEnvQuery];
          if (!envConfig) {
            return buildOpenAIErrorResponse(404, `未找到环境 "${targetEnvQuery}"。`, "env_not_found");
          }
          if (!envConfig.enabled) {
            return buildOpenAIErrorResponse(403, `环境 "${targetEnvQuery}" 当前已禁用。`, "env_disabled");
          }
          const resp = await poolManager.send(targetEnvQuery, envConfig, {
            method: "GET",
            path: "/models",
            headers: cleanHeaders,
            signal,
          });
          return preserveSignInOn401(resp);
        }

        const modelsMap = buildProviderModels(config);
        const now = Math.floor(Date.now() / 1000);
        const data = Object.keys(modelsMap).map((id) => ({
          id,
          object: "model",
          created: now,
          owned_by: PROVIDER_ID,
        }));
        return new Response(JSON.stringify({ object: "list", data }), {
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        });
      }

      // Extract body text
      let bodyText = null;
      if (init.body !== undefined && init.body !== null) {
        if (typeof init.body === "string") {
          bodyText = init.body;
        } else if (init.body instanceof Uint8Array || Buffer.isBuffer(init.body)) {
          bodyText = Buffer.from(init.body).toString("utf-8");
        } else if (typeof init.body.text === "function") {
          bodyText = await init.body.text();
        } else {
          bodyText = String(init.body);
        }
      } else if (typeof input === "object" && input instanceof Request && method !== "GET" && method !== "HEAD") {
        bodyText = await input.clone().text();
      }

      // Route by model in JSON body (or fallback to header / single enabled env for GET requests)
      let envId;
      let envConfig;
      let rewrittenBody = bodyText;

      if (bodyText && bodyText.trim().startsWith("{")) {
        let parsedBody;
        try {
          parsedBody = JSON.parse(bodyText);
        } catch (err) {
          return buildOpenAIErrorResponse(
            400,
            `请求体不是合法的 JSON：${err.message}`,
            "invalid_request_error",
            "INVALID_JSON"
          );
        }

        if (typeof parsedBody.model === "string") {
          const route = resolveModelRoute(parsedBody.model, config);
          envId = route.envId;
          envConfig = route.envConfig;
          parsedBody.model = route.realModelName;
          rewrittenBody = JSON.stringify(parsedBody);
        }
      }

      if (!envId) {
        const envHeader = envOverrideHeader || parsedUrl.searchParams.get("env") || "";
        if (envHeader && config.environments?.[envHeader]) {
          envId = envHeader;
          envConfig = config.environments[envHeader];
          if (!envConfig.enabled) {
            const err = new Error(`环境 "${envId}" 当前已禁用，请在配置页启用后再试。`);
            err.code = "ENV_DISABLED";
            throw err;
          }
        } else {
          const enabledEnvs = getEnabledEnvironments(config);
          if (enabledEnvs.length === 1) {
            [envId, envConfig] = enabledEnvs[0];
          } else if (config.defaultEnv && config.environments?.[config.defaultEnv]?.enabled) {
            envId = config.defaultEnv;
            envConfig = config.environments[config.defaultEnv];
          } else {
            const err = new Error(
              "无法确定目标内网环境：请求未包含 model 字段，且未设置可用的默认环境。请先打开 Magpie Portal 配置页完成配置。"
            );
            err.code = "ENV_NOT_FOUND";
            throw err;
          }
        }
      }

      // Strip placeholder /v1 prefix if present so transport applies the environment's own apiPath cleanly
      let upstreamPath = parsedUrl.pathname + parsedUrl.search;
      if (upstreamPath.startsWith("/v1/")) {
        upstreamPath = upstreamPath.slice(3);
      } else if (upstreamPath === "/v1") {
        upstreamPath = "/";
      }

      const resp = await poolManager.send(envId, envConfig, {
        method,
        path: upstreamPath,
        headers: cleanHeaders,
        body: rewrittenBody,
        signal,
      });
      return preserveSignInOn401(resp);
    } catch (err) {
      // Rethrow native AbortError when caller explicitly aborted so Magpie host handles cancellation properly
      if (signal?.aborted && (err?.name === "AbortError" || err?.code === "ABORT_ERR")) {
        throw err;
      }
      return formatErrorToResponse(err);
    }
  };
}

/**
 * Resolve configPath from plugin ctx (respecting Magpie's data directory when no env override is set).
 */
function resolvePluginConfigPath(ctx, explicitConfigPath) {
  if (explicitConfigPath) return explicitConfigPath;
  if (process.env.MAGPIE_PORTAL_CONFIG || process.env.MAGPIE_BRIDGE_CONFIG) return undefined;
  // In Magpie, ctx.magpie is defined and ctx.directory is Magpie's config directory (respects `magpie data move` & XDG)
  if (ctx?.magpie && typeof ctx.directory === "string" && ctx.directory.trim()) {
    const primary = join(ctx.directory, "portal.json");
    const legacy = join(ctx.directory, "bridge.json");
    if (!existsSync(primary) && existsSync(legacy)) {
      return legacy;
    }
    return primary;
  }
  return undefined;
}

/**
 * Build a human-friendly account label reflecting configured environments.
 */
function buildAccountLabel(config) {
  const enabled = getEnabledEnvironments(config).map(([id]) => id);
  if (enabled.length === 0) return "Magpie Portal";
  if (enabled.length <= 2) return `Magpie Portal (${enabled.join(", ")})`;
  return `Magpie Portal (${enabled.length} envs)`;
}

/**
 * Create a self-contained Magpie Portal plugin runtime (used by MagpiePortalPlugin and unit/E2E tests).
 * @param {{ ctx?: Record<string, any>, configPath?: string, transportOptions?: Record<string, any>, registerProcessHooks?: boolean }} [options]
 */
function createMagpiePortalRuntime(options = {}) {
  const resolvedConfigPath = resolvePluginConfigPath(options.ctx, options.configPath);
  const configStore = new ConfigStore(resolvedConfigPath);
  const poolManager = new PoolManager({
    configStore,
    transportOptions: options.transportOptions,
    registerProcessHooks: options.registerProcessHooks,
  });
  const portalFetch = createPortalFetch({ configStore, poolManager });

  /**
   * Sync models into a provider object in-place (for OpenCode 1.x compatibility).
   * @param {Record<string, any>} providerObj
   */
  function syncProviderModels(providerObj) {
    configStore.reloadIfChanged({ throwOnError: false });
    const models = buildProviderModels(configStore.getConfig());
    if (providerObj && typeof providerObj === "object") {
      providerObj.models = models;
    }
    return models;
  }

  /** @type {import('./ui/config-server.mjs').ConfigServerHandle | null} */
  let activeConfigServer = null;

  const hooks = {
    /**
     * OpenCode / Magpie config hook: registers magpie-portal provider and initial models.
     */
    async config(opencodeConfig) {
      configStore.reloadIfChanged({ throwOnError: false });
      const models = buildProviderModels(configStore.getConfig());

      if (!opencodeConfig.provider) {
        opencodeConfig.provider = {};
      }

      const existing = opencodeConfig.provider[PROVIDER_ID] || {};
      opencodeConfig.provider[PROVIDER_ID] = {
        ...existing,
        id: PROVIDER_ID,
        name: existing.name || PROVIDER_NAME,
        npm: existing.npm || "@ai-sdk/openai-compatible",
        api: existing.api || VIRTUAL_BASE_URL,
        options: {
          ...(existing.options || {}),
          baseURL: VIRTUAL_BASE_URL,
          apiKey: PLACEHOLDER_API_KEY,
        },
        models,
      };
    },

    /**
     * Magpie & OpenCode dynamic model discovery hook.
     * Called automatically after OAuth login, on `magpie sync`, and on `magpie provider refresh`.
     */
    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth } = {}) {
        const res = configStore.reloadIfChanged({ throwOnError: false });
        if (res.error || configStore.getLastError()) {
          return {
            ...(provider?.models || {}),
            [FELL_BACK]: true,
            [FELL_BACK_WHY]: configStore.getLastError() || res.error,
          };
        }
        return buildRuntimeModels(configStore.getConfig());
      },
    },

    /**
     * OpenCode / Magpie auth hook:
     * - OAuth method launches the local visual configuration UI on 127.0.0.1:<random-port>.
     * - Loader injects custom fetch routing.
     */
    auth: {
      provider: PROVIDER_ID,
      single: true,
      ...(PROVIDER_ICON ? { icon: PROVIDER_ICON } : {}),
      async loader(getAuth, provider) {
        const auth = typeof getAuth === "function" ? await getAuth() : null;
        // In OpenCode 1.x/2.x when unsigned, return empty object; in Magpie loader is called only for signed-in accounts
        if (getAuth && !auth) {
          return {};
        }
        if (provider) {
          syncProviderModels(provider);
        }
        return {
          apiKey: PLACEHOLDER_API_KEY,
          baseURL: VIRTUAL_BASE_URL,
          fetch: portalFetch,
        };
      },
      methods: [
        {
          type: "oauth",
          label: "Configure Internal Models (Visual Web UI)",
          labels: {
            zh: "可视化配置内网模型环境 (Magpie Portal)",
          },
          async authorize(_inputs, { signal: authSignal } = {}) {
            if (authSignal?.aborted) {
              return { type: "failed", error: "配置已取消" };
            }

            // Close any lingering temporary config server from an abandoned attempt
            if (activeConfigServer) {
              try {
                await activeConfigServer.close();
              } catch {
                // ignore
              }
              activeConfigServer = null;
            }

            const server = await startConfigServer({
              configStore,
              poolManager,
              host: "127.0.0.1",
              port: 0,
              mode: "oauth",
              transportOptions: options.transportOptions,
            });
            activeConfigServer = server;

            const closeCurrent = async () => {
              try {
                await server.close();
              } catch {
                // ignore
              }
              if (activeConfigServer === server) {
                activeConfigServer = null;
              }
            };

            // Only guard abort during authorize() itself; do NOT keep listening to authSignal
            // after authorize() returns, because Magpie's authorize RPC context ends as soon as
            // authorize() resolves (callback() receives its own long-lived cbSignal).
            if (authSignal?.aborted) {
              await closeCurrent();
              return { type: "failed", error: "配置已取消" };
            }

            return {
              url: server.url,
              instructions:
                "请在浏览器中配置内网模型环境，完成后点击「保存并完成」即可自动关闭配置页并刷新模型列表。",
              method: "auto",
              async callback(_code, { signal: cbSignal } = {}) {
                let timer = null;
                const onAbort = () => {
                  closeCurrent();
                };
                if (cbSignal?.aborted) {
                  await closeCurrent();
                  return { type: "failed", error: "配置已取消" };
                }
                cbSignal?.addEventListener("abort", onAbort, { once: true });

                try {
                  const timeoutPromise = new Promise((resolve) => {
                    timer = setTimeout(() => {
                      closeCurrent();
                      resolve({ completed: false, cancelled: true, timedOut: true });
                    }, SIGN_IN_TIMEOUT_MS);
                    timer.unref?.();
                  });

                  const outcome = await Promise.race([server.waitForComplete(), timeoutPromise]);
                  if (outcome.timedOut) {
                    return { type: "failed", error: "可视化配置页等待超时，请重新点击连接。" };
                  }
                  if (outcome.cancelled || cbSignal?.aborted) {
                    return { type: "failed", error: "配置已取消" };
                  }
                  configStore.reloadIfChanged({ throwOnError: false });
                  const cfg = configStore.getConfig();
                  return {
                    type: "success",
                    provider: PROVIDER_ID,
                    accountId: buildAccountLabel(cfg),
                    access: `magpie-portal-${Date.now()}`,
                    refresh: "magpie-portal-configured",
                    expires: Date.now() + TEN_YEARS_MS,
                  };
                } finally {
                  if (timer) clearTimeout(timer);
                  cbSignal?.removeEventListener("abort", onAbort);
                  await closeCurrent();
                }
              },
            };
          },
        },
        {
          type: "oauth",
          label: "Use Existing Local portal.json (No Browser)",
          labels: {
            zh: "直接使用本地已有配置文件连接（无需浏览器）",
          },
          async authorize() {
            return {
              url: "",
              instructions: `将直接读取本地配置 ${configStore.getPath()}`,
              method: "auto",
              async callback() {
                const res = configStore.reloadIfChanged({ throwOnError: false });
                if (res.error) {
                  return { type: "failed", error: res.error };
                }
                const cfg = configStore.getConfig();
                if (!existsSync(configStore.getPath()) || Object.keys(cfg.environments || {}).length === 0) {
                  return {
                    type: "failed",
                    error: `未在 ${configStore.getPath()} 找到有效环境配置，请改用「可视化配置内网模型环境」。`,
                  };
                }
                return {
                  type: "success",
                  provider: PROVIDER_ID,
                  accountId: buildAccountLabel(cfg),
                  access: `magpie-portal-${Date.now()}`,
                  refresh: "magpie-portal-configured",
                  expires: Date.now() + TEN_YEARS_MS,
                };
              },
            };
          },
        },
      ],
    },
  };

  return {
    hooks,
    configStore,
    poolManager,
    portalFetch,
    syncProviderModels,
    dispose: async () => {
      if (activeConfigServer) {
        await activeConfigServer.close();
        activeConfigServer = null;
      }
      await poolManager.disposeAll();
    },
  };
}

/**
 * Standard Magpie / OpenCode Provider Plugin export.
 * @param {Record<string, any>} [ctx]
 */
export async function MagpiePortalPlugin(ctx) {
  const runtime = createMagpiePortalRuntime({ ctx });
  return runtime.hooks;
}

export default MagpiePortalPlugin;

// Internal helpers bundled as a non-function object for tests (ignored by Magpie's plugin loader)
export const _internal = {
  PROVIDER_ID,
  PROVIDER_NAME,
  VIRTUAL_BASE_URL,
  PLACEHOLDER_API_KEY,
  FELL_BACK,
  FELL_BACK_WHY,
  buildOpenAIErrorResponse,
  formatErrorToResponse,
  getEnabledEnvironments,
  buildProviderModels,
  buildRuntimeModels,
  resolveModelRoute,
  sanitizeIncomingHeaders,
  createPortalFetch,
  createMagpiePortalRuntime,
};
