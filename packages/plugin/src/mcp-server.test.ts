import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

test("StepVoice MCP stdio server initializes, lists 7 tools, runs doctor, starts/stops mock session", async () => {
  const bundled = resolve(process.cwd(), "plugins/stepvoice/server/stepvoice-mcp.cjs");
  const target = existsSync(bundled)
    ? bundled
    : resolve(process.cwd(), "packages/plugin/dist/mcp-server.js");

  const proc = spawn(process.execPath, [target], { stdio: ["pipe", "pipe", "pipe"] });
  const responses = new Map<number, any>();
  let buf = "";

  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk: string) => {
    buf += chunk;
    let idx = buf.indexOf("\n");
    while (idx >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) {
        const msg = JSON.parse(line);
        if (typeof msg.id === "number") responses.set(msg.id, msg);
      }
      idx = buf.indexOf("\n");
    }
  });

  const callRpc = async (id: number, method: string, params?: Record<string, unknown>) => {
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const deadline = Date.now() + 5000;
    while (!responses.has(id) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    return responses.get(id);
  };

  try {
    const init = await callRpc(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test", version: "0.1.0" },
    });
    assert.equal(init?.result?.serverInfo?.name, "stepvoice");

    const list = await callRpc(2, "tools/list");
    const names = (list?.result?.tools ?? []).map((t: any) => t.name);
    assert.equal(names.length, 7);
    assert.ok(names.includes("stepvoice_start"));
    assert.ok(names.includes("stepvoice_doctor"));
    assert.ok(names.includes("stepvoice_speak"));

    const doc = await callRpc(3, "tools/call", { name: "stepvoice_doctor", arguments: {} });
    const docData = JSON.parse(doc.result.content[0].text);
    assert.ok(typeof docData.stepfun_ws_url === "string");
    assert.ok(typeof docData.node_version === "string");

    const started = await callRpc(4, "tools/call", {
      name: "stepvoice_start",
      arguments: { provider: "mock" },
    });
    const startData = JSON.parse(started.result.content[0].text);
    assert.equal(startData.ok, true);
    assert.ok(startData.url.startsWith("http://127.0.0.1:"));
    assert.equal(startData.launch.launched, false);
    assert.equal(startData.launch.strategy, "side-panel");

    const spoken = await callRpc(5, "tools/call", {
      name: "stepvoice_speak",
      arguments: { text: "修好了！\n```ts\nconst a = 1;\n```\n单测全绿。" },
    });
    const speakData = JSON.parse(spoken.result.content[0].text);
    assert.equal(speakData.ok, true);
    assert.equal(speakData.codeBlocksRemoved, 1);

    const stopped = await callRpc(6, "tools/call", { name: "stepvoice_stop", arguments: {} });
    assert.equal(JSON.parse(stopped.result.content[0].text).stopped, true);
  } finally {
    proc.stdin.end();
    await new Promise<void>((resolveExit) => {
      const t = setTimeout(() => {
        proc.kill();
        resolveExit();
      }, 500);
      t.unref?.();
      proc.once("exit", () => {
        clearTimeout(t);
        resolveExit();
      });
    });
  }
});
