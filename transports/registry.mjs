// transports/registry.mjs — Pluggable transport factory registry

/**
 * @typedef {Object} TransportRequest
 * @property {string} method
 * @property {string} path
 * @property {Record<string, string>} [headers]
 * @property {string | Uint8Array | null} [body]
 * @property {AbortSignal} [signal]
 */

/**
 * @typedef {Object} Transport
 * @property {() => Promise<void>} init
 * @property {(req: TransportRequest) => Promise<Response>} send
 * @property {() => Promise<void>} dispose
 */

/**
 * @typedef {Object} TransportMeta
 * @property {string} type
 * @property {string} label
 * @property {string} description
 * @property {boolean} [implemented]
 */

/** @type {Map<string, { factory: Function, meta: TransportMeta }>} */
const registry = new Map();

/**
 * Register a transport implementation by type name.
 * @param {string} type
 * @param {(envId: string, envConfig: any, options?: any) => Transport} factory
 * @param {Partial<TransportMeta>} [meta]
 */
export function registerTransport(type, factory, meta = {}) {
  if (!type || typeof type !== "string") {
    throw new Error("registerTransport requires a non-empty string type.");
  }
  if (typeof factory !== "function") {
    throw new Error(`registerTransport("${type}") requires a factory function.`);
  }
  registry.set(type, {
    factory,
    meta: {
      type,
      label: meta.label || type,
      description: meta.description || "",
      implemented: meta.implemented !== false,
    },
  });
}

/**
 * Check if a transport type is registered.
 * @param {string} type
 */
export function hasTransport(type) {
  return registry.has(type);
}

/**
 * Create a transport instance for the given environment config.
 * @param {string} envId
 * @param {Record<string, any>} envConfig
 * @param {Record<string, any>} [options]
 * @returns {Transport}
 */
export function createTransport(envId, envConfig, options = {}) {
  const type = envConfig?.type;
  const entry = registry.get(type);
  if (!entry) {
    const available = Array.from(registry.keys()).join(", ") || "(无)";
    const err = new Error(
      `不支持的传输类型 "${type}"（环境: ${envId}）。当前已注册的传输类型：${available}。`
    );
    err.code = "UNSUPPORTED_TRANSPORT";
    throw err;
  }
  return entry.factory(envId, envConfig, options);
}

/**
 * List all registered transport types and metadata (for UI selection & diagnostics).
 * @returns {TransportMeta[]}
 */
export function listTransportTypes() {
  return Array.from(registry.values()).map((entry) => ({ ...entry.meta }));
}
