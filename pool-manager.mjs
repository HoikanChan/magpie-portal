// pool-manager.mjs — Multi-environment Transport lifecycle manager
// Features: lazy init, concurrent init deduplication, stream-aware active tracking,
// idle timeout reaping, config hot-reload invalidation, and process exit cleanup.

import { DEFAULT_IDLE_TIMEOUT_MS } from "./config.mjs";
import { createTransport } from "./transports/registry.mjs";
// Ensure built-in transports are registered
import "./transports/k8s-unix-socket.mjs";

/**
 * Wrap a Response so `onComplete` is called exactly once when the body stream finishes,
 * cancels, or errors (ensuring activeRequests stays accurate during SSE streaming).
 *
 * @param {Response} response
 * @param {() => void} onComplete
 * @returns {Response}
 */
function trackResponseLifecycle(response, onComplete) {
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    onComplete();
  };

  if (!response.body) {
    finish();
    return response;
  }

  const reader = response.body.getReader();
  const trackedStream = new ReadableStream({
    async pull(controller) {
      try {
        const { done: streamDone, value } = await reader.read();
        if (streamDone) {
          controller.close();
          finish();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        controller.error(err);
        finish();
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        finish();
      }
    },
  });

  return new Response(trackedStream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export class PoolManager {
  /**
   * @param {{
   *   configStore?: import('./config.mjs').ConfigStore,
   *   idleTimeoutMs?: number,
   *   idleCheckIntervalMs?: number,
   *   registerProcessHooks?: boolean,
   *   transportOptions?: Record<string, any>,
   * }} [options]
   */
  constructor(options = {}) {
    this.configStore = options.configStore || null;
    this.defaultIdleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.idleCheckIntervalMs = options.idleCheckIntervalMs ?? 30_000;
    this.transportOptions = options.transportOptions || {};

    /**
     * @type {Map<string, {
     *   transport: import('./transports/registry.mjs').Transport,
     *   initPromise: Promise<void>,
     *   lastUsedAt: number,
     *   activeRequests: number,
     *   ready: boolean,
     * }>}
     */
    this.entries = new Map();
    this._disposed = false;
    this._unsubConfig = null;
    this._reaperTimer = null;
    this._hooksRegistered = false;

    if (this.configStore) {
      this._unsubConfig = this.configStore.onChange(({ modifiedEnvs, removedEnvs }) => {
        for (const envId of [...modifiedEnvs, ...removedEnvs]) {
          this.disposeEnv(envId).catch((err) => {
            console.error(`[magpie-portal] Failed to dispose env "${envId}" on reload: ${err.message}`);
          });
        }
      });
    }

    this._startReaper();

    if (options.registerProcessHooks !== false) {
      this._registerProcessHooks();
    }
  }

  _getIdleTimeoutMs() {
    if (this.configStore) {
      const cfg = this.configStore.getConfig();
      if (cfg && Number.isFinite(cfg.idleTimeoutMs) && cfg.idleTimeoutMs >= 1000) {
        return cfg.idleTimeoutMs;
      }
    }
    return this.defaultIdleTimeoutMs;
  }

  _startReaper() {
    const interval = Math.max(500, Math.min(this.idleCheckIntervalMs, Math.floor(this._getIdleTimeoutMs() / 2)));
    this._reaperTimer = setInterval(() => {
      this.reapIdle().catch(() => {
        // ignore periodic reaper errors
      });
    }, interval);
    this._reaperTimer.unref?.();
  }

  _registerProcessHooks() {
    if (this._hooksRegistered) return;
    this._hooksRegistered = true;

    this._onExit = () => {
      // Synchronous best-effort cleanup during Node/Bun 'exit' event to prevent orphan ssh processes
      for (const [, entry] of this.entries) {
        try {
          if (entry.transport && typeof entry.transport.pool?.dispose === "function") {
            entry.transport.pool.dispose();
          } else {
            entry.transport?.dispose?.();
          }
        } catch {
          // ignore
        }
      }
      this.entries.clear();
    };

    // Only listen to 'exit' by default so we never intercept SIGINT/SIGTERM in Magpie's shared plugin host.
    // Standalone CLI scripts can register their own SIGINT/SIGTERM handlers and call disposeAll().
    process.once("exit", this._onExit);
  }

  _unregisterProcessHooks() {
    if (!this._hooksRegistered) return;
    this._hooksRegistered = false;
    if (this._onExit) {
      process.removeListener("exit", this._onExit);
    }
  }

  /**
   * Lazily initialize or reuse a Transport for envId (deduplicating concurrent init calls).
   * Increments activeRequests until the returned release() function is called.
   *
   * @param {string} envId
   * @param {Record<string, any>} envConfig
   * @returns {Promise<{ transport: import('./transports/registry.mjs').Transport, release: () => void }>}
   */
  async acquire(envId, envConfig) {
    if (this._disposed) {
      throw new Error("PoolManager 已关闭，无法创建新的连接。");
    }

    let entry = this.entries.get(envId);
    if (!entry) {
      const transport = createTransport(envId, envConfig, this.transportOptions);
      const initPromise = Promise.resolve().then(() => transport.init());
      entry = {
        transport,
        initPromise,
        lastUsedAt: Date.now(),
        activeRequests: 0,
        ready: false,
      };
      this.entries.set(envId, entry);

      // Ensure failed initialization cleans up map entry so future calls retry cleanly
      initPromise.then(
        () => {
          if (this.entries.get(envId) === entry) {
            entry.ready = true;
          }
        },
        () => {
          if (this.entries.get(envId) === entry) {
            this.entries.delete(envId);
            transport.dispose().catch(() => {});
          }
        }
      );
    }

    // Reserve an active slot while awaiting init so reaper won't evict mid-init
    entry.activeRequests += 1;
    entry.lastUsedAt = Date.now();

    try {
      await entry.initPromise;
    } catch (err) {
      entry.activeRequests = Math.max(0, entry.activeRequests - 1);
      throw err;
    }

    // If disposed/replaced while we were waiting for init, retry or fail cleanly
    if (this.entries.get(envId) !== entry) {
      entry.activeRequests = Math.max(0, entry.activeRequests - 1);
      if (this._disposed) {
        throw new Error("PoolManager 已关闭。");
      }
      return this.acquire(envId, envConfig);
    }

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      entry.activeRequests = Math.max(0, entry.activeRequests - 1);
      entry.lastUsedAt = Date.now();
    };

    return { transport: entry.transport, release };
  }

  /**
   * Send a request to a given environment with automatic lazy init and stream-aware active tracking.
   *
   * @param {string} envId
   * @param {Record<string, any>} envConfig
   * @param {import('./transports/registry.mjs').TransportRequest} req
   * @returns {Promise<Response>}
   */
  async send(envId, envConfig, req) {
    const { transport, release } = await this.acquire(envId, envConfig);
    try {
      const response = await transport.send(req);
      return trackResponseLifecycle(response, release);
    } catch (err) {
      release();
      throw err;
    }
  }

  /**
   * Check all active entries and dispose those idle longer than idleTimeoutMs with 0 active requests.
   * @param {number} [now=Date.now()]
   * @returns {Promise<string[]>} list of reaped envIds
   */
  async reapIdle(now = Date.now()) {
    const idleTimeoutMs = this._getIdleTimeoutMs();
    const toReap = [];
    for (const [envId, entry] of this.entries) {
      if (entry.activeRequests === 0 && now - entry.lastUsedAt >= idleTimeoutMs) {
        toReap.push(envId);
      }
    }
    for (const envId of toReap) {
      await this.disposeEnv(envId);
    }
    return toReap;
  }

  /**
   * Dispose and remove the Transport for a single environment.
   * @param {string} envId
   */
  async disposeEnv(envId) {
    const entry = this.entries.get(envId);
    if (!entry) return false;
    this.entries.delete(envId);
    try {
      await entry.transport.dispose();
    } catch (err) {
      console.error(`[magpie-portal] Error disposing transport for "${envId}": ${err.message}`);
    }
    return true;
  }

  /**
   * Return lightweight status snapshot for diagnostics / UI / tests.
   */
  getStatus() {
    const out = {};
    for (const [envId, entry] of this.entries) {
      out[envId] = {
        ready: entry.ready,
        activeRequests: entry.activeRequests,
        lastUsedAt: entry.lastUsedAt,
        pod: entry.transport?.pod || null,
      };
    }
    return out;
  }

  /**
   * Dispose all managed transports and clear timers/hooks.
   */
  async disposeAll() {
    this._disposed = true;
    if (this._reaperTimer) {
      clearInterval(this._reaperTimer);
      this._reaperTimer = null;
    }
    if (this._unsubConfig) {
      this._unsubConfig();
      this._unsubConfig = null;
    }
    this._unregisterProcessHooks();

    const envIds = Array.from(this.entries.keys());
    await Promise.allSettled(envIds.map((id) => this.disposeEnv(id)));
  }
}
