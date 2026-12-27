import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { WebSocketServer, type WebSocket } from "ws";
import type {
  CompanionPairingSummary,
  CompanionToGatewayMessage,
  GatewayToCompanionMessage,
} from "@stepvoice/protocol";
import { getCompanionHtml } from "@stepvoice/ui";
import { boundUtf8Bytes } from "./distiller.js";
import type { VoiceSessionController } from "./controller.js";

const PAIRING_TTL_MS = 5 * 60 * 1000;
const ESP32_CAPTION_MAX_BYTES = 255; // Matches openai/openai-live-esp32 live_transcript.h

export interface Esp32CaptionBlock {
  type: "caption";
  generation: number;
  id: number;
  role: "user" | "assistant" | "system";
  text: string;
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export function detectLanIpv4(): string {
  const nets = networkInterfaces();
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const net of entries) {
      if (net.family === "IPv4" && !net.internal && !net.address.startsWith("169.254.")) {
        return net.address;
      }
    }
  }
  return "127.0.0.1";
}

/**
 * Tier 3 Opt-In LAN Companion & ESP32-S3 Hardware Pairing Gateway.
 * - Strictly OFF by default; activated only when the user runs `/voice companion on`.
 * - Uses single-use 6-digit pairing codes (5-min TTL) exchanged for per-device 256-bit tokens.
 * - Serves Mobile PWA (`/`) and lightweight binary-PCM16 ESP32-S3 WebSocket (`/esp32/ws`).
 */
export class CompanionPairingManager {
  private readonly controller: VoiceSessionController;
  private server: Server | null = null;
  private wss: WebSocketServer | null = null;
  private port = 0;
  private lanIp = "127.0.0.1";

  private activeCode = "";
  private codeExpiresAt = 0;
  private readonly deviceTokens = new Set<string>();
  private readonly webClients = new Set<WebSocket>();
  private readonly esp32Clients = new Set<WebSocket>();
  private unsubOutbound: (() => void) | null = null;
  private captionGeneration = 1;
  private captionSeq = 0;

  constructor(controller: VoiceSessionController) {
    this.controller = controller;
  }

  async start(preferredPort = 0): Promise<CompanionPairingSummary> {
    if (this.server) {
      this.rotatePairingCode();
      return this.getSummary()!;
    }

    this.lanIp = detectLanIpv4();
    this.rotatePairingCode();
    const html = getCompanionHtml();

    const server = createServer((req, res) => void this.handleHttp(req, res, html));
    const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

    server.on("upgrade", (req, socket, head) => {
      const parsed = this.parseUrl(req);
      const token = parsed?.searchParams.get("token") ?? "";
      if (!parsed || !this.isValidDeviceToken(token)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      if (parsed.pathname === "/ws") {
        wss.handleUpgrade(req, socket, head, (ws) => this.attachWebClient(ws));
        return;
      }
      if (parsed.pathname === "/esp32/ws") {
        wss.handleUpgrade(req, socket, head, (ws) => this.attachEsp32Client(ws));
        return;
      }
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(preferredPort, "0.0.0.0", () => {
        server.off("error", reject);
        resolve();
      });
    });

    this.port = (server.address() as AddressInfo).port;
    this.server = server;
    this.wss = wss;

    this.unsubOutbound = this.controller.onCompanionOutbound((msg) => {
      this.broadcastToWeb(msg);
      this.broadcastToEsp32(msg);
    });

    const summary = this.getSummary()!;
    this.controller.setPairingSummary(summary);
    return summary;
  }

  async stop(): Promise<void> {
    this.unsubOutbound?.();
    this.unsubOutbound = null;
    this.activeCode = "";
    this.codeExpiresAt = 0;
    this.deviceTokens.clear();

    for (const ws of [...this.webClients, ...this.esp32Clients]) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    this.webClients.clear();
    this.esp32Clients.clear();

    if (this.wss) {
      this.wss.close();
      this.wss = null;
    }

    const server = this.server;
    this.server = null;
    this.port = 0;
    this.controller.setPairingSummary(null);

    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        setTimeout(resolve, 200).unref();
      });
    }
  }

  rotatePairingCode(): string {
    this.activeCode = String(randomInt(100000, 999999));
    this.codeExpiresAt = Date.now() + PAIRING_TTL_MS;
    const summary = this.getSummary();
    if (summary) this.controller.setPairingSummary(summary);
    return this.activeCode;
  }

  /** Exchange a valid one-time 6-digit code for a scoped device token. */
  claimPairingCode(code: string): { ok: true; token: string } | { ok: false; reason: string } {
    if (!this.activeCode || Date.now() > this.codeExpiresAt) {
      return { ok: false, reason: "pairing_code_expired" };
    }
    if (!safeEqual(code.trim(), this.activeCode)) {
      return { ok: false, reason: "invalid_pairing_code" };
    }
    // Single-use code: immediately invalidate to prevent replay
    this.activeCode = "";
    this.codeExpiresAt = 0;
    const token = randomBytes(32).toString("hex");
    this.deviceTokens.add(token);
    const summary = this.getSummary();
    if (summary) this.controller.setPairingSummary(summary);
    return { ok: true, token };
  }

  getSummary(): CompanionPairingSummary | null {
    if (!this.server) return null;
    return {
      active: true,
      code: this.activeCode,
      lanUrl: `http://${this.lanIp}:${this.port}/pair`,
      esp32WsUrl: `ws://${this.lanIp}:${this.port}/esp32/ws`,
      expiresAt: this.codeExpiresAt,
      pairedClients: this.webClients.size + this.esp32Clients.size,
    };
  }

  formatTerminalCard(): string {
    const s = this.getSummary();
    if (!s) return "Companion gateway is not active.";
    return [
      "┌────────────────────────────────────────────────────────┐",
      "│  StepVoice 局域网伴侣配对（手机 PWA / ESP32-S3 硬件）   │",
      `│  配对页: ${s.lanUrl.padEnd(44)}│`,
      `│  一次性配对码: ${(s.code || "(已使用)").padEnd(38)}│`,
      `│  ESP32 WS: ${s.esp32WsUrl.padEnd(42)}│`,
      "│  安全提示: 配对码 5 分钟内单次有效，用完执行 /voice companion off │",
      "└────────────────────────────────────────────────────────┘",
    ].join("\n");
  }

  private isValidDeviceToken(token: string): boolean {
    if (!token) return false;
    for (const valid of this.deviceTokens) {
      if (safeEqual(token, valid)) return true;
    }
    return false;
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse, html: string): Promise<void> {
    const parsed = this.parseUrl(req);
    if (!parsed) {
      res.writeHead(400);
      res.end("Bad Request");
      return;
    }

    if (parsed.pathname === "/pair" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(PAIRING_PAGE_HTML);
      return;
    }

    if (parsed.pathname === "/pair/claim" && req.method === "POST") {
      const body = await this.readBody(req, 4096);
      let code = "";
      try {
        code = String((JSON.parse(body) as { code?: string }).code ?? "");
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, reason: "invalid_json" }));
        return;
      }
      const claimed = this.claimPairingCode(code);
      res.writeHead(claimed.ok ? 200 : 401, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(
        JSON.stringify(
          claimed.ok
            ? {
                ok: true,
                token: claimed.token,
                capsuleUrl: `/?token=${claimed.token}`,
                esp32WsUrl: `/esp32/ws?token=${claimed.token}`,
              }
            : claimed,
        ),
      );
      return;
    }

    const token = parsed.searchParams.get("token") ?? "";
    if (!this.isValidDeviceToken(token)) {
      res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Unauthorized: pair at /pair first");
      return;
    }

    if (parsed.pathname === "/" || parsed.pathname === "/index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(html);
      return;
    }

    res.writeHead(404);
    res.end("Not Found");
  }

  private attachWebClient(ws: WebSocket): void {
    this.webClients.add(ws);
    this.syncSummary();
    ws.send(JSON.stringify({ type: "snapshot", snapshot: this.controller.getSnapshot() }));

    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString("utf8")) as CompanionToGatewayMessage;
        this.controller.handleCompanionMessage(msg);
      } catch {
        // ignore
      }
    });

    ws.on("close", () => {
      this.webClients.delete(ws);
      this.syncSummary();
    });
  }

  /**
   * Lightweight ESP32-S3 hardware protocol:
   * - Binary frames in/out: raw 24kHz signed 16-bit mono PCM (zero base64 overhead on MCU!)
   * - Text frames: tiny JSON control & 255-byte UTF-8 bounded caption blocks.
   */
  private attachEsp32Client(ws: WebSocket): void {
    this.esp32Clients.add(ws);
    this.syncSummary();
    ws.send(
      JSON.stringify({
        type: "hello",
        sampleRate: 24000,
        format: "pcm_s16le",
        captionMaxBytes: ESP32_CAPTION_MAX_BYTES,
        state: this.controller.getSnapshot().state,
      }),
    );

    ws.on("message", (raw, isBinary) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
        if (buf.length > 0) {
          this.controller.handleCompanionMessage({
            type: "audio.append",
            audioBase64: buf.toString("base64"),
          });
        }
        return;
      }
      try {
        const msg = JSON.parse(raw.toString("utf8")) as CompanionToGatewayMessage;
        this.controller.handleCompanionMessage(msg);
      } catch {
        // ignore
      }
    });

    ws.on("close", () => {
      this.esp32Clients.delete(ws);
      this.syncSummary();
    });
  }

  private broadcastToWeb(msg: GatewayToCompanionMessage): void {
    if (this.webClients.size === 0) return;
    const wire = JSON.stringify(msg);
    for (const ws of this.webClients) {
      if (ws.readyState === ws.OPEN) {
        try {
          ws.send(wire);
        } catch {
          // ignore
        }
      }
    }
  }

  private broadcastToEsp32(msg: GatewayToCompanionMessage): void {
    if (this.esp32Clients.size === 0) return;
    if (msg.type === "audio.delta") {
      const pcm = Buffer.from(msg.deltaBase64, "base64");
      for (const ws of this.esp32Clients) {
        if (ws.readyState === ws.OPEN) ws.send(pcm, { binary: true });
      }
      return;
    }
    if (msg.type === "audio.clear") {
      const wire = JSON.stringify({ type: "audio.clear", reason: msg.reason });
      for (const ws of this.esp32Clients) {
        if (ws.readyState === ws.OPEN) ws.send(wire);
      }
      return;
    }
    if (msg.type === "transcript.user" || msg.type === "transcript.assistant") {
      const block: Esp32CaptionBlock = {
        type: "caption",
        generation: this.captionGeneration,
        id: ++this.captionSeq,
        role: msg.type === "transcript.user" ? "user" : "assistant",
        text: boundUtf8Bytes(msg.text, ESP32_CAPTION_MAX_BYTES, "…"),
      };
      const wire = JSON.stringify(block);
      for (const ws of this.esp32Clients) {
        if (ws.readyState === ws.OPEN) ws.send(wire);
      }
    }
  }

  private syncSummary(): void {
    const summary = this.getSummary();
    if (summary) this.controller.setPairingSummary(summary);
  }

  private parseUrl(req: IncomingMessage): URL | null {
    try {
      return new URL(req.url ?? "/", `http://127.0.0.1:${this.port || 80}`);
    } catch {
      return null;
    }
  }

  private readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
    return new Promise((resolve) => {
      let data = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        if (data.length + chunk.length <= maxBytes) data += chunk;
      });
      req.on("end", () => resolve(data));
      req.on("error", () => resolve(""));
    });
  }
}

const PAIRING_PAGE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>StepVoice Companion Pairing</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0c0f14;color:#eef2f7;font-family:-apple-system,sans-serif;padding:20px}
  .card{width:100%;max-width:340px;background:#141922;border:1px solid rgba(255,255,255,.1);border-radius:18px;padding:24px;text-align:center}
  h1{font-size:18px;margin:0 0 8px}p{font-size:13px;color:#8b95a5;margin:0 0 18px}
  input{width:100%;box-sizing:border-box;padding:12px;font-size:22px;letter-spacing:6px;text-align:center;border-radius:12px;border:1px solid rgba(255,255,255,.15);background:#0c0f14;color:#fff;margin-bottom:14px}
  button{width:100%;padding:12px;border-radius:12px;border:0;background:#2563eb;color:#fff;font-size:15px;font-weight:600;cursor:pointer}
  #err{color:#fda4af;font-size:12px;margin-top:10px;min-height:16px}
</style></head><body><div class="card">
  <h1>🎙 StepVoice 手机伴侣</h1>
  <p>请输入 Step Code 终端显示的 6 位一次性配对码</p>
  <input id="code" inputmode="numeric" maxlength="6" placeholder="000000" autofocus />
  <button id="go">连接 Step Code</button>
  <div id="err"></div>
</div><script>
  document.getElementById("go").onclick = async () => {
    const code = document.getElementById("code").value.trim();
    const res = await fetch("/pair/claim", { method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({ code }) });
    const data = await res.json();
    if (data.ok) location.href = data.capsuleUrl;
    else document.getElementById("err").textContent = "配对失败：" + (data.reason || "invalid");
  };
</script></body></html>`;
