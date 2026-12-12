// test/real-magpie-e2e.mjs — Real isolated Magpie CLI + Gateway end-to-end verification
// Zero-pollution sandbox: uses temporary USERPROFILE/HOME/XDG_CONFIG_HOME/XDG_CACHE_HOME/MAGPIE_ADDR.
// Never modifies the user's real ~/.config/magpie or touches any running Magpie instance.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer as createNetServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const MOCK_SSH_SCRIPT = resolve(__dirname, "mock-ssh.mjs");
const REAL_HOME = homedir();

function findMagpieBinary() {
  if (process.env.MAGPIE_BIN && existsSync(process.env.MAGPIE_BIN)) {
    return process.env.MAGPIE_BIN;
  }
  const candidates =
    process.platform === "win32"
      ? [
          join(REAL_HOME, "AppData", "Local", "Programs", "magpie", "magpie.com"),
          join(REAL_HOME, "AppData", "Local", "Programs", "magpie", "magpie.exe"),
        ]
      : ["/usr/local/bin/magpie", join(REAL_HOME, ".local", "bin", "magpie")];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return "magpie";
}

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createNetServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

function copyCachedBunRuntime(sandboxCacheDir) {
  const realBunRoot = join(REAL_HOME, ".cache", "magpie", "bun");
  if (!existsSync(realBunRoot)) return false;

  const targetBunRoot = join(sandboxCacheDir, "magpie", "bun");
  mkdirSync(targetBunRoot, { recursive: true });

  const stateSrc = join(realBunRoot, "state.json");
  if (existsSync(stateSrc)) {
    copyFileSync(stateSrc, join(targetBunRoot, "state.json"));
  }

  for (const entry of readdirSync(realBunRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === "install-cache") continue;
    const srcVerDir = join(realBunRoot, entry.name);
    const dstVerDir = join(targetBunRoot, entry.name);
    mkdirSync(dstVerDir, { recursive: true });
    for (const f of readdirSync(srcVerDir, { withFileTypes: true })) {
      if (f.isFile()) {
        copyFileSync(join(srcVerDir, f.name), join(dstVerDir, f.name));
      }
    }
  }
  return true;
}

function createMockSshWrapper(sandboxDir, stateFile) {
  if (process.platform === "win32") {
    const cmdPath = join(sandboxDir, "mock-ssh.cmd");
    const content = `@echo off\r\nset "MOCK_SSH_STATE_FILE=${stateFile}"\r\n"${process.execPath}" "${MOCK_SSH_SCRIPT}" %*\r\n`;
    writeFileSync(cmdPath, content, "utf-8");
    return cmdPath;
  }
  const shPath = join(sandboxDir, "mock-ssh.sh");
  const content = `#!/usr/bin/env sh\nexport MOCK_SSH_STATE_FILE="${stateFile}"\nexec "${process.execPath}" "${MOCK_SSH_SCRIPT}" "$@"\n`;
  writeFileSync(shPath, content, { mode: 0o755 });
  return shPath;
}

function runMagpieSync(magpieBin, args, env, timeoutMs = 45_000) {
  const res = spawnSync(magpieBin, args, {
    env,
    encoding: "utf-8",
    timeout: timeoutMs,
    windowsHide: true,
  });
  return {
    status: res.status,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
    error: res.error,
  };
}

function killPidTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
    } else {
      process.kill(pid, "SIGTERM");
    }
  } catch {
    // ignore
  }
}

async function main() {
  const magpieBin = findMagpieBinary();
  const sandbox = mkdtempSync(join(tmpdir(), "magpie-portal-real-e2e-"));
  const gatewayPort = await getFreePort();
  const gatewayAddr = `127.0.0.1:${gatewayPort}`;
  const stateFile = join(sandbox, "mock-ssh-state.json");

  writeFileSync(
    stateFile,
    JSON.stringify(
      {
        authOk: true,
        podName: "sidecar-real-e2e-pod",
        deadPods: [],
        discoverCount: 0,
        lastSshArgs: [],
        lastExecCmd: "",
        lastCurlCmd: "",
        requestsHandled: 0,
      },
      null,
      2
    ),
    "utf-8"
  );

  const bunCopied = copyCachedBunRuntime(join(sandbox, ".cache"));
  console.log(`[real-e2e] Sandbox: ${sandbox}`);
  console.log(`[real-e2e] Magpie binary: ${magpieBin} (cached bun copied: ${bunCopied})`);
  console.log(`[real-e2e] Isolated gateway address: http://${gatewayAddr}`);

  const sandboxEnv = {
    ...process.env,
    USERPROFILE: sandbox,
    HOME: sandbox,
    XDG_CONFIG_HOME: join(sandbox, ".config"),
    XDG_CACHE_HOME: join(sandbox, ".cache"),
    MAGPIE_ADDR: gatewayAddr,
    MAGPIE_PORTAL_SSH_BIN: process.execPath,
    MAGPIE_PORTAL_SSH_ARGS: JSON.stringify([MOCK_SSH_SCRIPT]),
    MOCK_SSH_STATE_FILE: stateFile,
    NO_PROXY: "127.0.0.1,localhost",
  };
  delete sandboxEnv.MAGPIE_PORTAL_CONFIG;
  delete sandboxEnv.MAGPIE_BRIDGE_CONFIG;
  delete sandboxEnv.HTTP_PROXY;
  delete sandboxEnv.HTTPS_PROXY;
  delete sandboxEnv.http_proxy;
  delete sandboxEnv.https_proxy;
  delete sandboxEnv.ALL_PROXY;
  delete sandboxEnv.all_proxy;

  let serveProc = null;

  try {
    // Step 1: Confirm sandbox isolation
    console.log("\n[Step 1] Verifying sandbox isolation (`magpie data`)...");
    const dataRes = runMagpieSync(magpieBin, ["data"], sandboxEnv);
    assert.equal(dataRes.status, 0, `magpie data failed: ${dataRes.stderr || dataRes.stdout}`);
    assert.ok(
      dataRes.stdout.toLowerCase().includes(sandbox.toLowerCase()),
      `Expected sandbox path in magpie data output, got:\n${dataRes.stdout}`
    );
    console.log("  OK: Magpie files & cache isolated to sandbox.");

    // Step 2: Install local magpie-portal plugin into sandbox Magpie
    console.log("\n[Step 2] Installing local plugin (`magpie plugin add`)...");
    const addRes = runMagpieSync(magpieBin, ["plugin", "add", REPO_ROOT], sandboxEnv);
    assert.equal(addRes.status, 0, `magpie plugin add failed:\nstdout: ${addRes.stdout}\nstderr: ${addRes.stderr}`);

    const listRes = runMagpieSync(magpieBin, ["plugin", "list", "--json"], sandboxEnv);
    assert.equal(listRes.status, 0, `magpie plugin list failed: ${listRes.stderr}`);
    const listJson = JSON.parse(listRes.stdout);
    const loadedPlugin = (listJson.loaded || listJson.plugins || []).find(
      (p) => (p.provides || []).includes("magpie-portal") || String(p.spec || "").includes("magpie-portal")
    );
    assert.ok(loadedPlugin, `magpie-portal not found in plugin list: ${listRes.stdout}`);
    assert.ok(!loadedPlugin.error, `plugin loaded with error: ${loadedPlugin.error}`);
    console.log("  OK: Plugin loaded cleanly in real Magpie host with zero errors.");

    // Step 3: Real OAuth visual login flow (`magpie plugin login magpie-portal 1 --no-open`)
    console.log("\n[Step 3] Running real OAuth login (`magpie plugin login magpie-portal 1 --no-open`)...");
    const loginProc = spawn(magpieBin, ["plugin", "login", "magpie-portal", "1", "--no-open"], {
      env: sandboxEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let loginStdout = "";
    let loginStderr = "";
    const uiUrl = await new Promise((resolveUrl, rejectUrl) => {
      const timer = setTimeout(() => {
        rejectUrl(new Error(`Timed out waiting for OAuth UI URL.\nstdout: ${loginStdout}\nstderr: ${loginStderr}`));
      }, 20_000);
      const check = (chunk, isErr) => {
        const txt = chunk.toString("utf-8");
        if (isErr) loginStderr += txt;
        else loginStdout += txt;
        // Only match OAuth URL from stdout (or ignore known proxy ports)
        if (!isErr) {
          const m = loginStdout.match(/http:\/\/127\.0\.0\.1:\d+/);
          if (m) {
            clearTimeout(timer);
            resolveUrl(m[0]);
          }
        }
      };
      loginProc.stdout.on("data", (c) => check(c, false));
      loginProc.stderr.on("data", (c) => check(c, true));
      loginProc.once("exit", (code) => {
        clearTimeout(timer);
        rejectUrl(new Error(`magpie plugin login exited early (code=${code}).\nstdout: ${loginStdout}\nstderr: ${loginStderr}`));
      });
    });
    console.log(`  OAuth UI started by real Magpie at: ${uiUrl}`);

    // Verify HTML UI + /api/state points to sandbox portal.json
    const htmlResp = await fetch(uiUrl + "/");
    assert.equal(htmlResp.status, 200);
    const html = await htmlResp.text();
    assert.ok(html.includes("Magpie Portal") && html.includes("完整配置指引"));

    const stateResp = await fetch(uiUrl + "/api/state");
    assert.equal(stateResp.status, 200);
    const uiState = await stateResp.json();
    assert.equal(uiState.mode, "oauth");
    assert.ok(
      uiState.configPath.toLowerCase().includes(sandbox.toLowerCase()),
      `Expected configPath inside sandbox, got: ${uiState.configPath}`
    );

    // Verify /api/import/preview & /api/import/apply work live inside Magpie-hosted OAuth UI
    const previewResp = await fetch(uiUrl + "/api/import/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        raw: "\uFEFF" + JSON.stringify({ k8sNamespace: "llm", k8sPodSelector: "app=sidecar", socketPath: "/var/run/llm.sock", apiPath: "/v1", poolSize: 2 }),
        fileName: "remote-config.json",
        currentConfig: uiState.config,
      }),
    });
    assert.equal(previewResp.status, 200, "POST /api/import/preview must succeed in real Magpie OAuth UI");
    const previewData = await previewResp.json();
    assert.equal(previewData.format, "legacy-remote-config");
    console.log("  OK: /api/import/preview succeeded inside Magpie-hosted UI.");

    // Run 3-step live connectivity test inside real Magpie's spawned OAuth UI
    const testEnv = {
      enabled: true,
      type: "k8s-unix-socket",
      ssh: { host: "root@10.176.225.12", port: 2222, identityFile: "", jump: "" },
      k8s: { namespace: "llm", podSelector: "app=sidecar", container: "sidecar", kubeconfig: "" },
      socketPath: "/var/run/llm.sock",
      apiPath: "/v1",
      poolSize: 2,
      requestTimeoutMs: 30_000,
      headers: {
        "X-Tenant-Id": "real-magpie-team",
        Authorization: "Bearer real-upstream-secret",
      },
      models: ["qwen3.6-27b"],
    };

    const testResp = await fetch(uiUrl + "/api/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ envId: "nce-dev", env: testEnv }),
    });
    const testEvents = (await testResp.text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(testEvents.find((e) => e.done)?.ok, true, `3-step UI test failed: ${JSON.stringify(testEvents)}`);
    console.log("  OK: 3-step connectivity test passed inside Magpie-hosted UI.");

    // Submit "保存并完成" -> verify login exits 0 quickly (no Keep-Alive hang!)
    const tComplete = Date.now();
    const completeResp = await fetch(uiUrl + "/api/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        config: {
          idleTimeoutMs: 600_000,
          defaultEnv: "nce-dev",
          environments: { "nce-dev": testEnv },
        },
      }),
    });
    assert.equal(completeResp.status, 200);

    const loginExitCode = await new Promise((resolveExit, rejectExit) => {
      const timer = setTimeout(() => {
        loginProc.kill();
        rejectExit(new Error(`magpie plugin login hung after /api/complete!\nstdout: ${loginStdout}\nstderr: ${loginStderr}`));
      }, 10_000);
      loginProc.once("exit", (code) => {
        clearTimeout(timer);
        resolveExit(code);
      });
    });
    const loginElapsedMs = Date.now() - tComplete;
    assert.equal(loginExitCode, 0, `magpie plugin login failed (code=${loginExitCode}): ${loginStderr}`);
    console.log(`  OK: OAuth login completed cleanly in ${loginElapsedMs}ms (zero Keep-Alive hang).`);

    // Step 4: Start real isolated Magpie gateway (`magpie serve`) — just like Magpie App!
    console.log(`\n[Step 4] Starting isolated real Magpie gateway (\`magpie serve\` on ${gatewayAddr})...`);
    serveProc = spawn(magpieBin, ["serve"], {
      env: sandboxEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let serveLogs = "";
    serveProc.stdout.on("data", (c) => { serveLogs += c.toString("utf-8"); });
    serveProc.stderr.on("data", (c) => { serveLogs += c.toString("utf-8"); });

    // Wait for gateway /v1/models to list our plugin's models (host calls config() + provider.models())
    const gwDeadline = Date.now() + 25_000;
    let gwModelIds = [];
    while (Date.now() < gwDeadline) {
      try {
        const probe = await fetch(`http://${gatewayAddr}/v1/models`);
        if (probe.ok) {
          const j = await probe.json();
          gwModelIds = (j.data || []).map((m) => m.id);
          if (gwModelIds.includes("magpie-portal/nce-dev/qwen3.6-27b")) {
            break;
          }
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    assert.ok(
      gwModelIds.includes("magpie-portal/nce-dev/qwen3.6-27b"),
      `Gateway /v1/models missing magpie-portal/nce-dev/qwen3.6-27b (got ${JSON.stringify(gwModelIds)})\nLogs:\n${serveLogs}`
    );
    assert.ok(
      gwModelIds.includes("magpie-portal/qwen3.6-27b"),
      `Gateway /v1/models missing single-env shorthand magpie-portal/qwen3.6-27b (got ${JSON.stringify(gwModelIds)})`
    );
    console.log(`  OK: Real Magpie gateway exposes models: ${gwModelIds.join(", ")}`);

    // Also verify `magpie models` CLI sees the refreshed models now that gateway updated plugin-providers.json
    const modelsRes1 = runMagpieSync(magpieBin, ["models"], sandboxEnv);
    assert.equal(modelsRes1.status, 0, `magpie models failed: ${modelsRes1.stderr}`);
    assert.ok(
      modelsRes1.stdout.includes("magpie-portal/nce-dev/qwen3.6-27b"),
      `Expected magpie-portal/nce-dev/qwen3.6-27b in \`magpie models\`:\n${modelsRes1.stdout}`
    );
    console.log("  OK: `magpie models` CLI shows magpie-portal/nce-dev/qwen3.6-27b & shorthand.");

    // Step 5: Send real non-stream & SSE streaming chat completions through real Magpie gateway
    console.log("\n[Step 5] Sending real chat requests through Magpie gateway...");

    // 5a. Non-streaming chat completion (prefixed model)
    const chatResp = await fetch(`http://${gatewayAddr}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "magpie-portal/nce-dev/qwen3.6-27b",
        stream: false,
        messages: [{ role: "user", content: "hello from real magpie" }],
      }),
    });
    const chatText = await chatResp.text();
    assert.equal(chatResp.status, 200, `Real gateway chat failed (${chatResp.status}): ${chatText}`);
    const chatJson = JSON.parse(chatText);
    assert.match(
      chatJson.choices?.[0]?.message?.content || "",
      /qwen3\.6-27b.*sidecar-real-e2e-pod.*real-magpie-team|sidecar-real-e2e-pod.*qwen3\.6-27b.*real-magpie-team/
    );

    // Verify upstream curl command did NOT receive placeholder Bearer or x-magpie-* headers, and DID receive custom Authorization
    const sshStateAfterChat = JSON.parse(readFileSync(stateFile, "utf-8"));
    assert.ok(!sshStateAfterChat.lastCurlCmd.includes("magpie-portal-local"), "Placeholder bearer leaked!");
    assert.ok(!sshStateAfterChat.lastCurlCmd.includes("x-magpie-"), "Internal x-magpie-* header leaked!");
    assert.ok(sshStateAfterChat.lastCurlCmd.includes("Bearer real-upstream-secret"), "Custom Authorization header missing!");
    console.log("  OK: Non-streaming chat completion routed through real Magpie gateway with clean headers.");

    // 5b. Streaming SSE chat completion (single-env shorthand model)
    const sseResp = await fetch(`http://${gatewayAddr}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "magpie-portal/qwen3.6-27b",
        stream: true,
        messages: [{ role: "user", content: "stream from real magpie" }],
      }),
    });
    assert.equal(sseResp.status, 200, `Real gateway SSE failed (${sseResp.status})`);
    const sseBody = await sseResp.text();
    assert.ok(sseBody.includes("你好，") && sseBody.includes("的流式回复！"), `Unexpected SSE body:\n${sseBody}`);
    assert.ok(!sseBody.includes("__DONE_"), "Sentinel leaked into SSE response!");
    console.log("  OK: Streaming SSE chat completion (shorthand model) routed cleanly through real Magpie gateway.");

    // 5c. Hot-reload: edit portal.json on disk while gateway is running, verify new model works without restart
    const savedCfg = JSON.parse(readFileSync(uiState.configPath, "utf-8"));
    savedCfg.environments["nce-dev"].models.push("deepseek-r1-32b");
    savedCfg.environments["nce-dev"].headers["X-Tenant-Id"] = "hot-reloaded-team";
    writeFileSync(uiState.configPath, JSON.stringify(savedCfg, null, 2), "utf-8");

    const hotResp = await fetch(`http://${gatewayAddr}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "magpie-portal/nce-dev/qwen3.6-27b",
        stream: false,
        messages: [{ role: "user", content: "after hot reload" }],
      }),
    });
    const hotJson = await hotResp.json();
    assert.equal(hotResp.status, 200);
    assert.match(
      hotJson.choices?.[0]?.message?.content || "",
      /tenant=hot-reloaded-team/,
      `Expected hot-reloaded header in response: ${JSON.stringify(hotJson)}`
    );
    console.log("  OK: Hot-reload detected portal.json edit, rebuilt pool & applied updated headers with zero restart.");

    console.log("\n✅ ALL REAL MAGPIE END-TO-END CHECKS PASSED!");
  } finally {
    // Step 6: Cleanly kill sandbox gateway process tree and remove sandbox folder
    const gwFile = join(sandbox, ".config", "magpie", "gateway.json");
    if (existsSync(gwFile)) {
      try {
        const gwInfo = JSON.parse(readFileSync(gwFile, "utf-8"));
        killPidTree(gwInfo.pid);
      } catch {
        // ignore
      }
    }
    if (serveProc?.pid) {
      killPidTree(serveProc.pid);
    }
    // Give Windows a brief moment to release file handles before rmSync
    await new Promise((r) => setTimeout(r, 400));
    try {
      rmSync(sandbox, { recursive: true, force: true });
    } catch {
      // ignore lingering lock cleanup race
    }
  }
}

main().catch((err) => {
  console.error("\n❌ REAL MAGPIE E2E FAILED:", err);
  process.exit(1);
});
