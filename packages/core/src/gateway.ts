import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import type { CompanionToGatewayMessage, GatewayToCompanionMessage } from "@stepvoice/protocol";
import { getCompanionHtml } from "@stepvoice/ui";
import type { VoiceSessionController } from "./controller.js";

export const DEFAULT_LOCAL_GATEWAY_PORT = 18795;

export interface LocalVoiceGatewayInfo {
  port: number;
  token: string;
  capsuleUrl: string;
  audioBridgeUrl: string;
  wsUrl: string;
  sdpUrl: string;
}

export interface LocalVoiceGatewayOptions {
  /** Called when a WebView client (like Step Code Ctrl+T) requests opening the audio bridge in the OS browser */
  onOpenExternal?: (audioBridgeUrl: string) => void;
}

type ClientRole = "full" | "audio" | "monitor";

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Security-hardened loopback HTTP + WebSocket + WebRTC SDP proxy gateway.
 * - Binds strictly to 127.0.0.1 (prefers 18795, falls back to ephemeral port 0).
 * - Requires a 256-bit per-run token on HTTP, WS upgrade, and WebRTC SDP endpoints.
 * - Rejects non-loopback Host/Origin headers (prevents DNS rebinding & cross-site hijacking).
 * - Supports multi-client sync: e.g., Step Code `Ctrl+T` side panel stays live as `"monitor"`
 *   while an OS browser tab runs as `"audio"` (Chromium hardware AEC) with zero double speaker playback.
 */
export class LocalVoiceGateway {
  private readonly controller: VoiceSessionController;
  private readonly options: LocalVoiceGatewayOptions;
  private readonly token: string;
  private server: Server | null = null;
  private wss: WebSocketServer | null = null;
  private readonly clients = new Map<WebSocket, { role: ClientRole }>();
  private unsubOutbound: (() => void) | null = null;
  private boundPort = 0;

  constructor(controller: VoiceSessionController, options: LocalVoiceGatewayOptions = {}) {
    this.controller = controller;
    this.options = options;
    this.token = randomBytes(32).toString("hex");
  }

  async start(preferredPort = 0): Promise<LocalVoiceGatewayInfo> {
    if (this.server) {
      return this.getInfo();
    }

    const html = getCompanionHtml();
    const server = createServer((req, res) => void this.handleHttp(req, res, html));
    const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

    server.on("upgrade", (req, socket, head) => {
      if (!this.isAllowedLoopbackRequest(req)) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      const parsed = this.parseRequestUrl(req);
      const tokenParam = parsed?.searchParams.get("token") ?? "";
      if (parsed?.pathname !== "/ws" || !constantTimeEquals(tokenParam, this.token)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }

      const rawRole = parsed.searchParams.get("role");
      const initialRole: ClientRole =
        rawRole === "audio" || rawRole === "monitor" ? rawRole : "full";

      wss.handleUpgrade(req, socket, head, (ws) => {
        this.attachClient(ws, initialRole);
      });
    });

    const listenOn = (port: number) =>
      new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });

    try {
      await listenOn(preferredPort);
    } catch (err) {
      if (preferredPort !== 0 && (err as NodeJS.ErrnoException)?.code === "EADDRINUSE") {
        await listenOn(0);
      } else {
        throw err;
      }
    }

    const addr = server.address() as AddressInfo;
    this.boundPort = addr.port;
    this.server = server;
    this.wss = wss;

    this.unsubOutbound = this.controller.onCompanionOutbound((msg) => {
      this.broadcastToClients(msg);
    });

    const info = this.getInfo();
    this.controller.setCapsuleUrl(info.capsuleUrl);
    return info;
  }

  getInfo(): LocalVoiceGatewayInfo {
    const capsuleUrl = `http://127.0.0.1:${this.boundPort}/`;
    const audioBridgeUrl = `http://127.0.0.1:${this.boundPort}/?role=audio`;
    const wsUrl = `ws://127.0.0.1:${this.boundPort}/ws?token=${this.token}`;
    const sdpUrl = `http://127.0.0.1:${this.boundPort}/webrtc/sdp?token=${this.token}`;
    return { port: this.boundPort, token: this.token, capsuleUrl, audioBridgeUrl, wsUrl, sdpUrl };
  }

  async stop(): Promise<void> {
    this.unsubOutbound?.();
    this.unsubOutbound = null;
    this.controller.setCapsuleUrl(null);
    this.controller.setCompanionConnected(false);

    for (const ws of this.clients.keys()) {
      try {
        ws.close(1000, "gateway_shutdown");
        ws.terminate();
      } catch {
        // ignore
      }
    }
    this.clients.clear();

    if (this.wss) {
      for (const client of this.wss.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
      this.wss.close();
      this.wss = null;
    }

    const server = this.server;
    this.server = null;
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        setTimeout(resolve, 200).unref();
      });
    }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse, html: string): Promise<void> {
    if (!this.isAllowedLoopbackRequest(req)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden: non-loopback host or origin");
      return;
    }

    const parsed = this.parseRequestUrl(req);
    if (!parsed) {
      res.writeHead(400);
      res.end("Bad Request");
      return;
    }

    if (parsed.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ ok: true, state: this.controller.getSnapshot().state }));
      return;
    }

    if (parsed.pathname === "/webrtc/sdp" && req.method === "POST") {
      const tokenParam = parsed.searchParams.get("token") ?? "";
      if (!constantTimeEquals(tokenParam, this.token)) {
        res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Unauthorized: invalid StepVoice session token");
        return;
      }
      const offerSdp = await this.readBody(req, 64 * 1024);
      try {
        const result = await this.controller.exchangeWebRTCSdp(offerSdp);
        res.writeHead(200, {
          "Content-Type": "application/sdp; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(result.answerSdp);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end(msg);
      }
      return;
    }

    if (parsed.pathname === "/" || parsed.pathname === "/index.html") {
      // Allow clean bare http://127.0.0.1:18795/ navigation on loopback (SOP + frame-ancestors + Sec-Fetch-Site protect it),
      // while still rejecting explicitly supplied invalid tokens.
      const explicitToken = parsed.searchParams.get("token");
      if (explicitToken !== null && !constantTimeEquals(explicitToken, this.token)) {
        res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Unauthorized: invalid StepVoice session token");
        return;
      }
      const injectedHtml = html.replace(
        "<script>",
        `<script>window.__STEPVOICE_TOKEN__=${JSON.stringify(this.token)};</script>\n  <script>`,
      );
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy":
          "default-src 'self'; frame-ancestors 'none'; script-src 'self' 'unsafe-inline' blob:; worker-src blob:; style-src 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:* ws://localhost:*;",
      });
      res.end(injectedHtml);
      return;
    }

    res.writeHead(404);
    res.end("Not Found");
  }

  private readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
    return new Promise((resolve) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        if (body.length + chunk.length <= maxBytes) body += chunk;
      });
      req.on("end", () => resolve(body));
      req.on("error", () => resolve(""));
    });
  }

  private attachClient(ws: WebSocket, initialRole: ClientRole): void {
    this.clients.set(ws, { role: initialRole });
    this.controller.setCompanionConnected(this.clients.size > 0);

    try {
      ws.send(JSON.stringify({ type: "snapshot", snapshot: this.controller.getSnapshot() }));
    } catch {
      // ignore
    }

    ws.on("message", (raw) => {
      try {
        const text = typeof raw === "string" ? raw : raw.toString("utf8");
        const msg = JSON.parse(text) as CompanionToGatewayMessage;
        if (msg.type === "client.role") {
          const entry = this.clients.get(ws);
          if (entry) entry.role = msg.role;
          return;
        }
        if (msg.type === "control.open_external") {
          this.options.onOpenExternal?.(this.getInfo().audioBridgeUrl);
          return;
        }
        this.controller.handleCompanionMessage(msg);
      } catch {
        // ignore malformed companion frames
      }
    });

    ws.on("close", () => {
      this.clients.delete(ws);
      this.controller.setCompanionConnected(this.clients.size > 0);
    });
  }

  private broadcastToClients(msg: GatewayToCompanionMessage): void {
    if (this.clients.size === 0) return;

    const isAudioFrame =
      msg.type === "audio.delta" ||
      msg.type === "audio.clear" ||
      msg.type === "webrtc.start" ||
      msg.type === "webrtc.dc_send" ||
      msg.type === "webrtc.stop";

    // If a dedicated "audio" client (OS browser tab with hardware AEC) is connected,
    // route audio strictly to it so Step Code Ctrl+T ("monitor"/"full") never plays duplicate echo!
    let hasDedicatedAudio = false;
    if (isAudioFrame) {
      for (const meta of this.clients.values()) {
        if (meta.role === "audio") {
          hasDedicatedAudio = true;
          break;
        }
      }
    }

    const serialized = JSON.stringify(msg);
    for (const [ws, meta] of this.clients.entries()) {
      if (ws.readyState !== ws.OPEN) continue;
      if (isAudioFrame) {
        if (meta.role === "monitor") continue;
        if (hasDedicatedAudio && meta.role !== "audio") continue;
      }
      try {
        ws.send(serialized);
      } catch {
        // ignore closed socket races
      }
    }
  }

  private parseRequestUrl(req: IncomingMessage): URL | null {
    try {
      return new URL(req.url ?? "/", `http://127.0.0.1:${this.boundPort || 80}`);
    } catch {
      return null;
    }
  }

  private isAllowedLoopbackRequest(req: IncomingMessage): boolean {
    const host = (req.headers.host ?? "").toLowerCase();
    const expectedHosts = new Set([`127.0.0.1:${this.boundPort}`, `localhost:${this.boundPort}`]);
    if (this.boundPort > 0 && !expectedHosts.has(host)) {
      return false;
    }

    const secFetchSite = String(req.headers["sec-fetch-site"] ?? "").toLowerCase();
    if (secFetchSite === "cross-site") {
      return false;
    }

    const origin = req.headers.origin;
    if (origin) {
      try {
        const u = new URL(origin);
        const isLoopback = u.hostname === "127.0.0.1" || u.hostname === "localhost";
        if (!isLoopback || Number(u.port) !== this.boundPort) {
          return false;
        }
      } catch {
        return false;
      }
    }
    return true;
  }
}
