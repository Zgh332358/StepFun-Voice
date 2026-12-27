import test from "node:test";
import assert from "node:assert/strict";
import { boundToolOutputJson, boundUtf8Bytes, SpokenWordDistiller } from "./distiller.js";

test("boundUtf8Bytes respects exact UTF-8 byte budget on CJK text", () => {
  const text = "这是一段包含中文字符和emoji🚀的长文本".repeat(20);
  const bounded = boundUtf8Bytes(text, 80);
  assert.ok(Buffer.byteLength(bounded, "utf8") <= 80);
  assert.ok(bounded.endsWith("…[已截断]"));
});

test("SpokenWordDistiller strips code fences, shortens paths, and extracts errors", () => {
  const distiller = new SpokenWordDistiller();
  const md = [
    "### 修复完成",
    "已更新 `D:\\projects\\demo\\src\\auth\\jwt.ts`：",
    "```ts",
    "export function verify(token: string) {",
    "  return Boolean(token);",
    "}",
    "```",
    "Error: TokenExpiredError at /home/dev/repo/src/auth/jwt.ts:42",
  ].join("\n");

  const summary = distiller.recordFinalReply(md);
  assert.equal(summary.codeBlocksRemoved, 1);
  assert.ok(!summary.spoken.includes("export function verify"));
  assert.ok(summary.spoken.includes("省略 3 行ts 代码"));
  assert.ok(summary.spoken.includes("jwt.ts"));
  assert.ok(!summary.spoken.includes("D:\\projects\\demo"));
  assert.equal(summary.errorLines.length, 1);
  assert.ok(distiller.getLastSummary("errors").includes("TokenExpiredError"));
  assert.ok(distiller.getLastSummary("diff_stat").includes("jwt.ts"));
});

test("SpokenWordDistiller throttles tool progress pulses properly", () => {
  let clock = 1000;
  const distiller = new SpokenWordDistiller({
    initialQuietMs: 4000,
    minCategoryGapMs: 5000,
    heartbeatMs: 15000,
    now: () => clock,
  });

  distiller.beginTurn();
  clock += 2000;
  assert.equal(distiller.maybeEmitToolPulse("read"), null);

  clock += 3000; // 5s elapsed
  const first = distiller.maybeEmitToolPulse("edit");
  assert.ok(first && first.includes("修改代码"));

  clock += 2000; // within minCategoryGapMs
  assert.equal(distiller.maybeEmitToolPulse("bash"), null);

  clock += 4000; // 6s since last, different category
  const second = distiller.maybeEmitToolPulse("bash");
  assert.ok(second && second.includes("运行命令"));

  clock += 16000; // heartbeat
  const hb = distiller.maybeEmitToolPulse("bash");
  assert.ok(hb && hb.includes("仍在处理"));
});

test("boundToolOutputJson guarantees output fits byte cap", () => {
  const huge = { data: "x".repeat(50_000) };
  const serialized = boundToolOutputJson(huge, 4096);
  assert.ok(Buffer.byteLength(serialized, "utf8") <= 4096);
  const parsed = JSON.parse(serialized) as { truncated?: boolean };
  assert.equal(parsed.truncated, true);
});
