// test/mock-ssh.mjs — Realistic mock SSH binary for deterministic E2E testing
// Simulates:
//   - BatchMode=yes probe (`echo __MAGPIE_SSH_OK__`)
//   - `kubectl get pods` (including pod drift state file!)
//   - `kubectl exec -i -n <ns> [-c <container>] <pod> -- sh` interactive shell handling:
//       * `echo __READY_xxx__`
//       * `curl -si --no-buffer ... --unix-socket ...` with heredoc body & sentinel printf
//       * SSE streaming, custom header echo, slow response (for abort testing), pod crash simulation

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as readline from "node:readline";

const stateFile = process.env.MOCK_SSH_STATE_FILE || "";
const args = process.argv.slice(2);

function readState() {
  if (!stateFile || !existsSync(stateFile)) {
    return {
      authOk: true,
      podName: "sidecar-pod-v1",
      deadPods: [],
      discoverCount: 0,
      lastSshArgs: [],
      lastExecCmd: "",
      lastCurlCmd: "",
      requestsHandled: 0,
    };
  }
  return JSON.parse(readFileSync(stateFile, "utf-8"));
}

function writeState(st) {
  if (!stateFile) return;
  writeFileSync(stateFile, JSON.stringify(st, null, 2), "utf-8");
}

const state = readState();
state.lastSshArgs = args;
writeState(state);

// Last arg is remote command (or last 2 args `echo __MAGPIE_SSH_OK__`)
const joinedTail = args.slice(-2).join(" ");
const lastArg = args[args.length - 1] || "";

// 1. Auth probe: `ssh ... host echo __MAGPIE_SSH_OK__`
if (joinedTail === "echo __MAGPIE_SSH_OK__") {
  if (!state.authOk) {
    process.stderr.write("Permission denied (publickey).\n");
    process.exit(255);
  }
  process.stdout.write("__MAGPIE_SSH_OK__\n");
  process.exit(0);
}

// 2. Pod discovery: `kubectl ... get pods ...`
if (lastArg.includes("get pods")) {
  if (!state.authOk) {
    process.stderr.write("Permission denied (publickey).\n");
    process.exit(255);
  }
  state.discoverCount = (state.discoverCount || 0) + 1;
  // Support pod drift: if podList is provided, pick based on discoverCount
  let chosen = state.podName || "sidecar-pod-v1";
  if (Array.isArray(state.podSequence) && state.podSequence.length > 0) {
    const idx = Math.min(state.discoverCount - 1, state.podSequence.length - 1);
    chosen = state.podSequence[idx];
    state.podName = chosen;
  }
  writeState(state);
  if (!chosen) {
    process.stderr.write("No resources found\n");
    process.exit(1);
  }
  process.stdout.write(chosen + "\n");
  process.exit(0);
}

// 3. Persistent session: `kubectl ... exec -i ... <pod> -- sh`
if (lastArg.includes("exec -i")) {
  state.lastExecCmd = lastArg;
  writeState(state);

  // Check if target pod is marked dead (simulating pod eviction/drift!)
  const deadPods = Array.isArray(state.deadPods) ? state.deadPods : [];
  for (const deadPod of deadPods) {
    if (lastArg.includes(`'${deadPod}'`) || lastArg.includes(` ${deadPod} `)) {
      process.stderr.write(`Error from server (NotFound): pods "${deadPod}" not found\n`);
      process.exit(1);
    }
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let inHeredoc = false;
  let heredocTag = "";
  let currentCurlLine = "";
  let heredocLines = [];
  let pendingRequest = null;

  function executeCurl(curlLine, bodyText, doneTag) {
    const curState = readState();
    curState.lastCurlCmd = curlLine;
    curState.requestsHandled = (curState.requestsHandled || 0) + 1;
    writeState(curState);

    // Parse URL path
    const urlMatch = curlLine.match(/http:\/\/localhost([^'"\s]+)/);
    const urlPath = urlMatch ? urlMatch[1] : "/v1/chat/completions";

    // Parse custom headers (-H 'Key: Value')
    const headers = {};
    const hdrRegex = /-H\s+'([^']+)'/g;
    let m;
    while ((m = hdrRegex.exec(curlLine)) !== null) {
      const idx = m[1].indexOf(":");
      if (idx > 0) {
        headers[m[1].slice(0, idx).trim().toLowerCase()] = m[1].slice(idx + 1).trim();
      }
    }

    // GET /models
    if (curlLine.includes("-X 'GET'") && urlPath.endsWith("/models")) {
      const payload = JSON.stringify({
        object: "list",
        data: [
          { id: "qwen3.6-27b", object: "model" },
          { id: "deepseek-r1-32b", object: "model" },
        ],
      });
      process.stdout.write(
        `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n${payload}\n${doneTag}0__\n`
      );
      return;
    }

    let parsedBody = {};
    try {
      parsedBody = bodyText ? JSON.parse(bodyText) : {};
    } catch {
      parsedBody = {};
    }

    // Simulate slow stream for abort/cancel isolation test
    if (parsedBody.messages?.[0]?.content === "__SLOW_STREAM__") {
      process.stdout.write(
        `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n` +
        `data: ${JSON.stringify({ choices: [{ delta: { content: "chunk-1" } }] })}\n\n`
      );
      // Keep running so client abort/cancel kills this mock ssh process!
      const interval = setInterval(() => {
        process.stdout.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "drip" } }] })}\n\n`);
      }, 200);
      process.on("SIGTERM", () => {
        clearInterval(interval);
        process.exit(0);
      });
      return;
    }

    // Simulate curl exit 7 (socket connection refused)
    if (curlLine.includes("/bad/socket.sock")) {
      process.stdout.write(`\n${doneTag}7__\n`);
      return;
    }

    // Streaming SSE response
    if (parsedBody.stream === true) {
      process.stdout.write(`HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nX-Mock-Pod: ${curState.podName}\r\n\r\n`);
      const tokens = [
        "你好，",
        "这是来自 ",
        `${parsedBody.model}`,
        ` (pod=${curState.podName}, tenant=${headers["x-tenant-id"] || "none"})`,
        " 的流式回复！",
      ];
      let i = 0;
      const timer = setInterval(() => {
        if (i < tokens.length) {
          const chunk = JSON.stringify({
            id: "chatcmpl-stream-1",
            model: parsedBody.model,
            choices: [{ index: 0, delta: { content: tokens[i] }, finish_reason: null }],
          });
          process.stdout.write(`data: ${chunk}\n\n`);
          i += 1;
        } else {
          clearInterval(timer);
          process.stdout.write(`data: [DONE]\n\n\n${doneTag}0__\n`);
        }
      }, 20);
      return;
    }

    // Standard non-streaming JSON chat completion
    const reply = JSON.stringify({
      id: "chatcmpl-mock-1",
      object: "chat.completion",
      model: parsedBody.model || "unknown",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: `OK from ${curState.podName} model=${parsedBody.model} tenant=${headers["x-tenant-id"] || "none"}`,
          },
          finish_reason: "stop",
        },
      ],
    });
    process.stdout.write(
      `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-Mock-Pod: ${curState.podName}\r\n\r\n${reply}\n${doneTag}0__\n`
    );
  }

  rl.on("line", (line) => {
    if (inHeredoc) {
      if (line === heredocTag) {
        inHeredoc = false;
        pendingRequest = { curlLine: currentCurlLine, bodyText: heredocLines.join("\n") };
        currentCurlLine = "";
        heredocLines = [];
      } else {
        heredocLines.push(line);
      }
      return;
    }

    if (line.startsWith("echo __READY_")) {
      const tag = line.slice(5).trim();
      process.stdout.write(tag + "\n");
      return;
    }

    if (line.startsWith("curl ")) {
      const hdMatch = line.match(/<<'([^']+)'$/);
      if (hdMatch) {
        inHeredoc = true;
        heredocTag = hdMatch[1];
        currentCurlLine = line;
        heredocLines = [];
      } else {
        pendingRequest = { curlLine: line, bodyText: "" };
      }
      return;
    }

    if (line.startsWith("printf '\\n__DONE_")) {
      const tagMatch = line.match(/(__DONE_[a-f0-9]+_)/);
      const doneTag = tagMatch ? tagMatch[1] : "__DONE_0_";
      if (pendingRequest) {
        const req = pendingRequest;
        pendingRequest = null;
        executeCurl(req.curlLine, req.bodyText, doneTag);
      }
    }
  });
}
