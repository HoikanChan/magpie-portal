// test/e2e.test.mjs — Comprehensive End-to-End verification for magpie-portal

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ConfigStore,
  exportConfig,
  mergeImportedConfig,
  previewImport,
  validateConfig,
} from "../config.mjs";
import { PoolManager } from "../pool-manager.mjs";
import * as opencodeEntry from "../opencode.mjs";
import * as indexEntry from "../index.mjs";
import { _internal } from "../index.mjs";

const {
  createMagpiePortalRuntime,
  PROVIDER_ID,
  buildProviderModels,
  buildRuntimeModels,
  resolveModelRoute,
  sanitizeIncomingHeaders,
  FELL_BACK,
} = _internal;
import { registerTransport } from "../transports/registry.mjs";
import { buildSshArgs, buildRemoteInstallCommands } from "../transports/base.mjs";
import { K8sUnixSocketTransport } from "../transports/k8s-unix-socket.mjs";
import vm from "node:vm";
import { renderConfigPageHtml, startConfigServer } from "../ui/config-server.mjs";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const MOCK_SSH_SCRIPT = resolve(__dirname, "mock-ssh.mjs");

/**
 * Create a spawnFn that redirects `ssh` invocations to `node test/mock-ssh.mjs`
 * with an isolated JSON state file for deterministic E2E testing.
 */
function createMockSshEnv(initialState = {}) {
  const dir = mkdtempSync(join(tmpdir(), "magpie-portal-e2e-"));
  const stateFile = join(dir, "mock-ssh-state.json");
  const baseState = {
    authOk: true,
    podName: "sidecar-pod-v1",
    deadPods: [],
    discoverCount: 0,
    lastSshArgs: [],
    lastExecCmd: "",
    lastCurlCmd: "",
    requestsHandled: 0,
    ...initialState,
  };
  writeFileSync(stateFile, JSON.stringify(baseState, null, 2), "utf-8");

  const spawnFn = (_bin, args, opts) => {
    return spawn(process.execPath, [MOCK_SSH_SCRIPT, ...args], {
      ...opts,
      env: { ...process.env, MOCK_SSH_STATE_FILE: stateFile },
    });
  };

  return {
    dir,
    stateFile,
    spawnFn,
    readState: () => JSON.parse(readFileSync(stateFile, "utf-8")),
    updateState: (patch) => {
      const cur = JSON.parse(readFileSync(stateFile, "utf-8"));
      writeFileSync(stateFile, JSON.stringify({ ...cur, ...patch }, null, 2), "utf-8");
    },
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup race on Windows
      }
    },
  };
}

function sampleEnv(overrides = {}) {
  return {
    enabled: overrides.enabled ?? true,
    type: overrides.type ?? "k8s-unix-socket",
    ssh: {
      host: "root@10.176.225.12",
      port: 2222,
      identityFile: "~/.ssh/custom_key",
      jump: "ops@bastion.internal",
      ...(overrides.ssh || {}),
    },
    k8s: {
      namespace: "llm",
      podSelector: "app=sidecar",
      container: "llm-sidecar",
      kubeconfig: "/etc/rancher/k3s/k3s.yaml",
      ...(overrides.k8s || {}),
    },
    socketPath: overrides.socketPath ?? "/var/run/llm.sock",
    apiPath: overrides.apiPath ?? "/v1",
    poolSize: overrides.poolSize ?? 2,
    requestTimeoutMs: overrides.requestTimeoutMs ?? 30_000,
    headers: overrides.headers ?? {
      "X-Tenant-Id": "team-ai",
      Authorization: "Bearer super-secret-token",
      "X-API-Key": "sk-12345",
    },
    models: overrides.models ?? ["qwen3.6-27b", "deepseek-r1-32b"],
  };
}

// ─── 1. Config: legacy import, conflicts, sanitization, hot-reload ───────

test("Config: legacy remote-config.json import, conflict resolution, and sanitized export", () => {
  const legacyJson = JSON.stringify({
    localPort: 18080,
    k8sNamespace: "llm-prod",
    k8sPodSelector: "app=vllm-sidecar",
    socketPath: "/var/run/vllm.sock",
    apiPath: "/v1",
    poolSize: 3,
  });

  const baseConfig = {
    idleTimeoutMs: 600000,
    defaultEnv: "legacy-tunnel",
    environments: {
      "legacy-tunnel": sampleEnv(),
    },
  };

  // Preview detects legacy format, conflict, and missing ssh.host & models
  const preview = previewImport(legacyJson, baseConfig, { fileName: "remote-config.json" });
  assert.equal(preview.format, "legacy-remote-config");
  assert.deepEqual(preview.conflicts, ["legacy-tunnel"]);
  assert.deepEqual(preview.pendingByEnv["legacy-tunnel"], ["ssh.host", "models"]);

  // Merge with keep-both allocates -2 suffix
  const kept = mergeImportedConfig(baseConfig, legacyJson, {
    conflictStrategy: "keep-both",
    fileName: "remote-config.json",
  });
  assert.deepEqual(kept.importedEnvIds, ["legacy-tunnel-2"]);
  assert.equal(kept.config.environments["legacy-tunnel-2"].k8s.namespace, "llm-prod");
  assert.equal(kept.config.environments["legacy-tunnel-2"].socketPath, "/var/run/vllm.sock");
  assert.equal(kept.config.environments["legacy-tunnel-2"].poolSize, 3);
  assert.ok(kept.config.environments["legacy-tunnel"], "original env preserved");

  // Merge with overwrite replaces existing
  const overwritten = mergeImportedConfig(baseConfig, legacyJson, {
    conflictStrategy: "overwrite",
    fileName: "remote-config.json",
  });
  assert.deepEqual(overwritten.importedEnvIds, ["legacy-tunnel"]);
  assert.equal(overwritten.config.environments["legacy-tunnel"].k8s.namespace, "llm-prod");

  // Sanitized export removes identityFile and sensitive headers (authorization / token / key)
  const exported = exportConfig(baseConfig, { envIds: ["legacy-tunnel"], sanitize: true });
  const expEnv = exported.data.environments["legacy-tunnel"];
  assert.equal(expEnv.ssh.identityFile, "");
  assert.equal(expEnv.headers["X-Tenant-Id"], "team-ai");
  assert.equal(expEnv.headers["Authorization"], undefined);
  assert.equal(expEnv.headers["X-API-Key"], undefined);
  assert.ok(exported.strippedByEnv["legacy-tunnel"].includes("ssh.identityFile"));
  assert.ok(exported.strippedByEnv["legacy-tunnel"].includes("headers.Authorization"));
  assert.ok(exported.strippedByEnv["legacy-tunnel"].includes("headers.X-API-Key"));

  // Validation flags missing ssh.host when enabled
  const validation = validateConfig(kept.config);
  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some((e) => e.includes("ssh.host")));
});

test("SSH arg builder & remote install command generator include -p, -i, -J", () => {
  const ssh = { host: "root@10.1.2.3", port: 2222, identityFile: "~/.ssh/mykey", jump: "ops@jump" };
  const args = buildSshArgs(ssh, { batchMode: true });
  assert.ok(args.includes("BatchMode=yes"));
  assert.ok(args.includes("-p") && args.includes("2222"));
  assert.ok(args.includes("-i"));
  assert.ok(args.includes("-J") && args.includes("ops@jump"));
  assert.equal(args[args.length - 1], "root@10.1.2.3");

  const cmds = buildRemoteInstallCommands(ssh, "ssh-ed25519 AAAAC3Nza test@local");
  assert.ok(cmds.localOneLiner.includes("-p 2222"));
  assert.ok(cmds.localOneLiner.includes("-J ops@jump"));
  assert.ok(cmds.remoteSnippet.includes("chmod 700 ~/.ssh"));
  assert.ok(cmds.remoteSnippet.includes("chmod 600 ~/.ssh/authorized_keys"));
});

// ─── 2. Transport E2E: GET/POST/SSE, flags, non-interactive auth, abort, pod drift ───

test("K8sUnixSocketTransport E2E: non-interactive auth failure, GET, POST, SSE, custom headers & SSH/kubectl flags", async () => {
  const mock = createMockSshEnv({ authOk: false });
  try {
    // 2a. Non-interactive SSH failure must reject cleanly with SSH_AUTH_FAILED
    const failTransport = new K8sUnixSocketTransport("nce-dev", sampleEnv(), {
      spawnFn: mock.spawnFn,
    });
    await assert.rejects(() => failTransport.init(), (err) => {
      assert.equal(err.code, "SSH_AUTH_FAILED");
      assert.match(err.message, /免密认证未通过/);
      return true;
    });
    await failTransport.dispose();

    // 2b. Enable SSH auth -> test GET /models, POST /chat/completions, SSE streaming
    mock.updateState({ authOk: true });
    const transport = new K8sUnixSocketTransport("nce-dev", sampleEnv(), {
      spawnFn: mock.spawnFn,
    });
    try {
      await transport.init();
      assert.equal(transport.pod, "sidecar-pod-v1");

      // Verify SSH -p, -i, -J and kubectl --kubeconfig / -c flags were passed
      const stAfterInit = mock.readState();
      assert.ok(stAfterInit.lastSshArgs.includes("-p"));
      assert.ok(stAfterInit.lastSshArgs.includes("2222"));
      assert.ok(stAfterInit.lastSshArgs.includes("-J"));
      assert.ok(stAfterInit.lastExecCmd.includes("--kubeconfig"));
      assert.ok(stAfterInit.lastExecCmd.includes("-c 'llm-sidecar'"));

      // GET /models
      const modelsResp = await transport.send({ method: "GET", path: "/models" });
      assert.equal(modelsResp.status, 200);
      const modelsJson = await modelsResp.json();
      assert.equal(modelsJson.data.length, 2);
      assert.equal(modelsJson.data[0].id, "qwen3.6-27b");

      // POST /chat/completions (non-stream) + custom headers forwarded
      const chatResp = await transport.send({
        method: "POST",
        path: "/chat/completions",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          stream: false,
          model: "qwen3.6-27b",
          messages: [{ role: "user", content: "hello" }],
        }),
      });
      assert.equal(chatResp.status, 200);
      const chatJson = await chatResp.json();
      assert.match(chatJson.choices[0].message.content, /OK from sidecar-pod-v1 model=qwen3\.6-27b tenant=team-ai/);

      // POST /chat/completions (SSE stream)
      const sseResp = await transport.send({
        method: "POST",
        path: "/chat/completions",
        body: JSON.stringify({
          stream: true,
          model: "qwen3.6-27b",
          messages: [{ role: "user", content: "stream please" }],
        }),
      });
      assert.equal(sseResp.status, 200);
      assert.match(sseResp.headers.get("content-type"), /text\/event-stream/i);
      const sseText = await sseResp.text();
      assert.ok(sseText.includes("你好，"));
      assert.ok(sseText.includes("的流式回复！"));
      assert.ok(sseText.includes("[DONE]"));
      assert.ok(!sseText.includes("__DONE_"), "sentinel must never leak into response body");
    } finally {
      await transport.dispose();
    }
  } finally {
    mock.cleanup();
  }
});

test("K8sUnixSocketTransport E2E: client abort & ReadableStream.cancel() kill session cleanly without polluting next request", async () => {
  const mock = createMockSshEnv();
  const transport = new K8sUnixSocketTransport(
    "abort-env",
    sampleEnv({ poolSize: 1 }),
    { spawnFn: mock.spawnFn, rebuildBackoffMs: 50 }
  );

  try {
    await transport.init();

    // 1. Abort via AbortSignal mid-stream
    const ac = new AbortController();
    const slowResp = await transport.send({
      method: "POST",
      path: "/chat/completions",
      body: JSON.stringify({ stream: true, model: "qwen3.6-27b", messages: [{ role: "user", content: "__SLOW_STREAM__" }] }),
      signal: ac.signal,
    });
    const reader = slowResp.body.getReader();
    const firstChunk = await reader.read();
    assert.equal(firstChunk.done, false);
    assert.ok(new TextDecoder().decode(firstChunk.value).includes("chunk-1"));

    // Abort mid-stream -> kills old session and triggers async rebuild
    ac.abort();
    await assert.rejects(() => reader.read());

    // Wait for session to rebuild, then send a fresh clean request
    const readyAfterAbort = await transport.pool.waitForReady(5000);
    assert.equal(readyAfterAbort, true);

    const cleanResp1 = await transport.send({
      method: "POST",
      path: "/chat/completions",
      body: JSON.stringify({ stream: false, model: "qwen3.6-27b", messages: [{ role: "user", content: "after-abort" }] }),
    });
    const cleanJson1 = await cleanResp1.json();
    assert.match(cleanJson1.choices[0].message.content, /OK from sidecar-pod-v1/);

    // 2. Cancel directly via ReadableStream.cancel()
    const slowResp2 = await transport.send({
      method: "POST",
      path: "/chat/completions",
      body: JSON.stringify({ stream: true, model: "qwen3.6-27b", messages: [{ role: "user", content: "__SLOW_STREAM__" }] }),
    });
    await slowResp2.body.cancel("user navigated away");

    const readyAfterCancel = await transport.pool.waitForReady(5000);
    assert.equal(readyAfterCancel, true);

    const cleanResp2 = await transport.send({
      method: "POST",
      path: "/chat/completions",
      body: JSON.stringify({ stream: false, model: "qwen3.6-27b", messages: [{ role: "user", content: "after-cancel" }] }),
    });
    const cleanJson2 = await cleanResp2.json();
    assert.match(cleanJson2.choices[0].message.content, /OK from sidecar-pod-v1/);
  } finally {
    await transport.dispose();
    mock.cleanup();
  }
});

test("K8sUnixSocketTransport E2E: Pod drift self-healing automatically re-discovers Pod after >= 2 rebuild failures", async () => {
  const mock = createMockSshEnv({
    podSequence: ["sidecar-pod-old", "sidecar-pod-new"],
    deadPods: [],
  });

  let rediscovered = null;
  const transport = new K8sUnixSocketTransport(
    "drift-env",
    sampleEnv({ poolSize: 1 }),
    {
      spawnFn: mock.spawnFn,
      rebuildBackoffMs: 40,
      podDriftThreshold: 2,
      onPodRediscovered: (oldPod, newPod) => {
        rediscovered = { oldPod, newPod };
      },
    }
  );

  try {
    await transport.init();
    assert.equal(transport.pod, "sidecar-pod-old");

    // Simulate pod eviction: old pod now fails kubectl exec immediately
    mock.updateState({ deadPods: ["sidecar-pod-old"] });

    // Kill the currently alive session and wait for its exit event to fire,
    // so it rebuilds against sidecar-pod-old, fails >= 2 times, triggers discoverPod(),
    // receives sidecar-pod-new, and recovers!
    const s = transport.pool.sessions[0];
    const deadProc = s.proc;
    const exited = new Promise((r) => deadProc.once("exit", r));
    deadProc.kill();
    await exited;

    // Wait until pod rediscovery completes and pool reaches idle again
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && (!rediscovered || !transport.pool.sessions.some((x) => x.state === "idle"))) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(transport.pod, "sidecar-pod-new");
    assert.deepEqual(rediscovered, { oldPod: "sidecar-pod-old", newPod: "sidecar-pod-new" });

    // Verify requests now hit the new pod seamlessly
    const resp = await transport.send({
      method: "POST",
      path: "/chat/completions",
      body: JSON.stringify({ stream: false, model: "qwen3.6-27b", messages: [{ role: "user", content: "after-drift" }] }),
    });
    const json = await resp.json();
    assert.match(json.choices[0].message.content, /OK from sidecar-pod-new/);
  } finally {
    await transport.dispose();
    mock.cleanup();
  }
});

// ─── 3. PoolManager: lazy init deduplication, hot-reload dispose, idle reap ───

test("PoolManager: concurrent init deduplication, hot-reload invalidation & idle timeout reaping", async () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-portal-pool-"));
  const cfgPath = join(dir, "portal.json");

  let initCalls = 0;
  let disposeCalls = 0;
  registerTransport("test-mock-transport", (envId) => ({
    envId,
    async init() {
      initCalls += 1;
      await new Promise((r) => setTimeout(r, 40));
    },
    async send(req) {
      return new Response(JSON.stringify({ ok: true, envId, path: req.path }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
    async dispose() {
      disposeCalls += 1;
    },
  }));

  const store = new ConfigStore(cfgPath);
  store.save({
    idleTimeoutMs: 1200,
    defaultEnv: "alpha",
    environments: {
      alpha: { enabled: true, type: "test-mock-transport", models: ["m1"] },
    },
  });

  const pm = new PoolManager({
    configStore: store,
    idleCheckIntervalMs: 60_000,
    registerProcessHooks: false,
  });

  try {
    // 5 concurrent requests must share a single init() call
    const cfg = store.getConfig();
    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        pm.send("alpha", cfg.environments.alpha, { method: "POST", path: "/chat/completions", body: "{}" })
      )
    );
    for (const r of responses) {
      const data = await r.json();
      assert.equal(data.ok, true);
    }
    assert.equal(initCalls, 1, "concurrent requests must deduplicate initPromise");
    assert.equal(pm.getStatus().alpha.activeRequests, 0, "activeRequests returns to 0 after bodies read");

    // Hot-reload modification disposes old pool
    store.save({
      idleTimeoutMs: 1200,
      defaultEnv: "alpha",
      environments: {
        alpha: { enabled: true, type: "test-mock-transport", models: ["m1", "m2"] },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(disposeCalls, 1, "modified env must be automatically disposed");
    assert.equal(pm.entries.has("alpha"), false);

    // Re-init then test idle reaping
    await (await pm.send("alpha", store.getConfig().environments.alpha, { method: "GET", path: "/models" })).text();
    assert.equal(initCalls, 2);
    assert.equal(pm.entries.has("alpha"), true);

    const reaped = await pm.reapIdle(Date.now() + 5000);
    assert.deepEqual(reaped, ["alpha"]);
    assert.equal(disposeCalls, 2);
    assert.equal(pm.entries.has("alpha"), false);
  } finally {
    await pm.disposeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 4. Full Magpie Plugin + OAuth Config UI End-to-End Flow ─────────────

test("Full E2E: Magpie plugin OAuth UI -> import/test/save -> model routing -> streaming SSE & error guidance", async () => {
  const mock = createMockSshEnv();
  const cfgPath = join(mock.dir, "portal.json");

  const runtime = createMagpiePortalRuntime({
    configPath: cfgPath,
    transportOptions: { spawnFn: mock.spawnFn },
    registerProcessHooks: false,
  });

  try {
    // 1. Trigger OAuth authorize() -> starts local visual config server on 127.0.0.1:<random>
    assert.equal(runtime.hooks.auth.provider, PROVIDER_ID);
    const oauthMethod = runtime.hooks.auth.methods.find((m) => m.type === "oauth");
    assert.ok(oauthMethod, "must expose OAuth method");

    const authResult = await oauthMethod.authorize();
    assert.match(authResult.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(authResult.method, "auto");

    // Start waiting for OAuth callback concurrently (just like Magpie does!)
    const callbackPromise = authResult.callback();

    // 2. Verify HTML UI renders properly and includes full user guide & onboarding content
    const htmlResp = await fetch(authResult.url + "/");
    assert.equal(htmlResp.status, 200);
    const html = await htmlResp.text();
    assert.ok(html.includes("Magpie Portal"));
    assert.ok(html.includes("完整配置指引"));
    assert.ok(html.includes("首次 SSH 免密登录引导"));
    assert.ok(html.includes("分步连通性测试"));

    // 3. Verify GET /api/state
    const stateResp = await fetch(authResult.url + "/api/state");
    const stateData = await stateResp.json();
    assert.equal(stateData.mode, "oauth");
    assert.equal(stateData.configPath, cfgPath);
    assert.ok(stateData.transportTypes.some((t) => t.type === "k8s-unix-socket"));

    // 4. Verify 3-step live NDJSON connectivity test via POST /api/test
    const testResp = await fetch(authResult.url + "/api/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ envId: "nce-dev", env: sampleEnv() }),
    });
    assert.equal(testResp.status, 200);
    const ndjsonLines = (await testResp.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const step1 = ndjsonLines.find((e) => e.step === 1 && e.status === "passed");
    const step2 = ndjsonLines.find((e) => e.step === 2 && e.status === "passed");
    const step3 = ndjsonLines.find((e) => e.step === 3 && e.status === "passed");
    const finalEvt = ndjsonLines.find((e) => e.done === true);
    assert.ok(step1, "Step 1 SSH auth should pass");
    assert.ok(step2 && step2.pod === "sidecar-pod-v1", "Step 2 K8s pod discovery should pass");
    assert.ok(step3, "Step 3 Model chat self-test should pass");
    assert.equal(finalEvt?.ok, true);

    // 5. Verify auto-discover models endpoint
    const discResp = await fetch(authResult.url + "/api/models/discover", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ envId: "nce-dev", env: sampleEnv() }),
    });
    const discData = await discResp.json();
    assert.deepEqual(discData.models, ["qwen3.6-27b", "deepseek-r1-32b"]);

    // 6. Click "保存并完成" (POST /api/complete) -> persists config, resolves OAuth callback, shuts down server
    const saveCompleteResp = await fetch(authResult.url + "/api/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        config: {
          idleTimeoutMs: 600000,
          defaultEnv: "nce-dev",
          environments: {
            "nce-dev": sampleEnv(),
            "disabled-env": sampleEnv({ enabled: false, models: ["hidden-model"] }),
          },
        },
      }),
    });
    assert.equal(saveCompleteResp.status, 200);
    assert.ok(existsSync(cfgPath), "config file must be saved on disk");

    const cbResult = await callbackPromise;
    assert.equal(cbResult.type, "success");
    assert.ok(cbResult.access);

    // Confirm temporary config server has shut down
    await assert.rejects(() => fetch(authResult.url + "/api/state"));

    // 7. Verify Magpie config() hook & auth.loader() model registration
    const opencodeCfg = {};
    await runtime.hooks.config(opencodeCfg);
    const providerCfg = opencodeCfg.provider[PROVIDER_ID];
    assert.ok(providerCfg, "provider registered");
    assert.ok(providerCfg.models["nce-dev/qwen3.6-27b"], "prefixed model registered");
    assert.ok(providerCfg.models["qwen3.6-27b"], "single-enabled-env shorthand model registered");
    assert.equal(providerCfg.models["disabled-env/hidden-model"], undefined, "disabled env hidden");

    const loaderOut = await runtime.hooks.auth.loader(async () => ({ type: "oauth", access: "ok" }), providerCfg);
    assert.equal(typeof loaderOut.fetch, "function");

    // Verify dynamic provider.models() returns full runtimeModel shape
    const runtimeModels = await runtime.hooks.provider.models(providerCfg, { auth: { type: "oauth" } });
    assert.ok(runtimeModels["nce-dev/qwen3.6-27b"]?.api?.url);
    assert.equal(runtimeModels["nce-dev/qwen3.6-27b"]?.providerID, PROVIDER_ID);
    assert.equal(runtimeModels["nce-dev/qwen3.6-27b"]?.status, "active");

    // 8. Route prefixed model call (`nce-dev/qwen3.6-27b`) with placeholder Authorization & x-magpie-* headers
    const routedResp = await loaderOut.fetch("http://magpie-portal.local/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        authorization: "Bearer magpie-portal-local",
        "x-magpie-caller-agent": "claude",
      },
      body: JSON.stringify({
        model: "nce-dev/qwen3.6-27b",
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(routedResp.status, 200);
    const routedJson = await routedResp.json();
    assert.equal(routedJson.model, "qwen3.6-27b");
    assert.match(routedJson.choices[0].message.content, /model=qwen3\.6-27b/);
    // Verify placeholder Authorization and x-magpie-* were stripped while env Authorization survived
    const sshSt = mock.readState();
    assert.ok(!sshSt.lastCurlCmd.includes("magpie-portal-local"), "placeholder bearer must never leak upstream");
    assert.ok(!sshSt.lastCurlCmd.includes("x-magpie-caller-agent"), "internal x-magpie-* headers must be stripped");
    assert.ok(sshSt.lastCurlCmd.includes("Bearer super-secret-token"), "envConfig Authorization header must be preserved");

    // 9. Route unprefixed shorthand call (`deepseek-r1-32b`) when only 1 env is enabled
    const shorthandResp = await loaderOut.fetch("http://magpie-portal.local/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-r1-32b",
        stream: true,
        messages: [{ role: "user", content: "stream" }],
      }),
    });
    assert.equal(shorthandResp.status, 200);
    const sseOut = await shorthandResp.text();
    assert.ok(sseOut.includes("deepseek-r1-32b"));
    assert.ok(sseOut.includes("[DONE]"));

    // 10. Calling disabled env returns standard OpenAI error JSON with Chinese guidance
    const errResp = await loaderOut.fetch("http://magpie-portal.local/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "disabled-env/hidden-model",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(errResp.status, 403);
    const errJson = await errResp.json();
    assert.ok(errJson.error?.message);
    assert.match(errJson.error.message, /禁用/);

    // 11. GET /v1/models lists all active models
    const listModelsResp = await loaderOut.fetch("http://magpie-portal.local/v1/models", { method: "GET" });
    assert.equal(listModelsResp.status, 200);
    const listModelsJson = await listModelsResp.json();
    assert.ok(listModelsJson.data.some((m) => m.id === "nce-dev/qwen3.6-27b"));
    assert.ok(listModelsJson.data.some((m) => m.id === "qwen3.6-27b"));

    // 12. Multi-env: verify buildProviderModels drops shorthand when 2+ envs enabled
    const multiModels = buildProviderModels({
      defaultEnv: "env-a",
      environments: {
        "env-a": { enabled: true, models: ["qwen"] },
        "env-b": { enabled: true, models: ["qwen"] },
      },
    });
    assert.ok(multiModels["env-a/qwen"]);
    assert.ok(multiModels["env-b/qwen"]);
    assert.equal(multiModels["qwen"], undefined);
    const multiRoute = resolveModelRoute("env-b/qwen", {
      defaultEnv: "env-a",
      environments: {
        "env-a": { enabled: true, models: ["qwen"] },
        "env-b": { enabled: true, models: ["qwen"] },
      },
    });
    assert.equal(multiRoute.envId, "env-b");
    assert.equal(multiRoute.realModelName, "qwen");
  } finally {
    await runtime.dispose();
    mock.cleanup();
  }
});

test("UI: embedded client-side JavaScript parses cleanly & SSH failure triggers onboarding guide", async () => {
  // 1. Validate inline <script> inside renderConfigPageHtml() parses with zero syntax errors
  const html = renderConfigPageHtml();
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, "HTML must contain inline <script>");
  assert.doesNotThrow(() => new vm.Script(match[1], { filename: "config-ui-inline.js" }));

  // 2. Verify /api/test emits needSshGuide=true when SSH key auth fails
  const mock = createMockSshEnv({ authOk: false });
  const cfgPath = join(mock.dir, "portal.json");
  const server = await startConfigServer({
    configStore: new ConfigStore(cfgPath),
    port: 0,
    mode: "standalone",
    transportOptions: { spawnFn: mock.spawnFn },
  });

  try {
    const resp = await fetch(server.url + "/api/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ envId: "nce-dev", env: sampleEnv() }),
    });
    const events = (await resp.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const step1Fail = events.find((e) => e.step === 1 && e.status === "failed");
    assert.ok(step1Fail, "Step 1 must fail when SSH auth is disabled");
    assert.equal(step1Fail.needSshGuide, true, "must trigger SSH keyless auth guide in UI");

    // 3. Verify /api/import/preview and /api/export endpoints work end-to-end
    const impResp = await fetch(server.url + "/api/import/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        raw: JSON.stringify({
          k8sNamespace: "llm",
          k8sPodSelector: "app=sidecar",
          socketPath: "/var/run/llm.sock",
        }),
        fileName: "remote-config.json",
      }),
    });
    const impData = await impResp.json();
    assert.equal(impData.format, "legacy-remote-config");
    assert.deepEqual(impData.pendingByEnv["legacy-tunnel"], ["ssh.host", "models"]);

    const expResp = await fetch(server.url + "/api/export", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        config: { environments: { "nce-dev": sampleEnv() } },
        sanitize: true,
      }),
    });
    const expData = await expResp.json();
    assert.equal(expData.data.environments["nce-dev"].ssh.identityFile, "");
    assert.equal(expData.data.environments["nce-dev"].headers.Authorization, undefined);
  } finally {
    await server.close();
    mock.cleanup();
  }
});

test("Magpie Host Contract: export purity, provider.models fellBack, header sanitization & OAuth abort", async () => {
  // 1. opencode.mjs MUST export ONLY plugin function(s) and zero non-function exports (OpenCode 1.x / Magpie check.mjs contract)
  const opencodeKeys = Object.keys(opencodeEntry);
  assert.deepEqual(opencodeKeys, ["MagpiePortalPlugin"]);
  assert.equal(typeof opencodeEntry.MagpiePortalPlugin, "function");

  // 2. index.mjs MUST export only ONE unique function (MagpiePortalPlugin === default) so direct load never invokes helpers
  const uniqueFns = new Set(Object.values(indexEntry).filter((v) => typeof v === "function"));
  assert.equal(uniqueFns.size, 1);
  assert.ok(uniqueFns.has(indexEntry.MagpiePortalPlugin));

  // 3. Header sanitization strips placeholder Bearer and x-magpie-* headers
  const { cleanHeaders, envOverrideHeader } = sanitizeIncomingHeaders({
    authorization: "Bearer magpie-portal-local",
    "x-magpie-caller-agent": "codex",
    "x-magpie-env": "nce-dev",
    "X-Custom": "ok",
  });
  assert.equal(cleanHeaders.authorization, undefined);
  assert.equal(cleanHeaders["x-magpie-caller-agent"], undefined);
  assert.equal(cleanHeaders["X-Custom"], "ok");
  assert.equal(envOverrideHeader, "nce-dev");

  // 4. Corrupted portal.json triggers Symbol.for("magpie.fellBack") in provider.models()
  const dir = mkdtempSync(join(tmpdir(), "magpie-portal-contract-"));
  const cfgPath = join(dir, "portal.json");
  writeFileSync(cfgPath, "{ broken json", "utf-8");
  const runtime = createMagpiePortalRuntime({ configPath: cfgPath, registerProcessHooks: false });
  try {
    const prevModels = buildRuntimeModels({ environments: { a: { enabled: true, models: ["m1"] } } });
    const res = await runtime.hooks.provider.models({ models: prevModels }, { auth: { type: "oauth" } });
    assert.equal(res[FELL_BACK], true, "must mark magpie.fellBack on corrupted JSON");
    assert.ok(res["a/m1"], "must preserve previous models on fallback");

    // 5. Aborting authSignal AFTER authorize() returns must NOT kill the config server (regression for ERR_CONNECTION_REFUSED)
    const oauthMethod = runtime.hooks.auth.methods[0];
    const authAc = new AbortController();
    const cbAc = new AbortController();
    const authRes = await oauthMethod.authorize(undefined, { signal: authAc.signal });
    authAc.abort(); // simulates Magpie Go defer cancel() on authorize RPC completion
    const bomImportResp = await fetch(authRes.url + "/api/import/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        raw: "\uFEFF" + JSON.stringify({ k8sNamespace: "llm", k8sPodSelector: "app=sidecar", socketPath: "/var/run/llm.sock" }),
        fileName: "remote-config.json",
      }),
    });
    assert.equal(bomImportResp.status, 200, "server must stay alive after authSignal ends and parse BOM JSON");

    // 6. OAuth callback respects cbSignal and closes server immediately when sign-in is cancelled
    const cbPromise = authRes.callback(undefined, { signal: cbAc.signal });
    cbAc.abort();
    const cbRes = await cbPromise;
    assert.equal(cbRes.type, "failed");
    await assert.rejects(() => fetch(authRes.url + "/api/state"));
  } finally {
    await runtime.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
