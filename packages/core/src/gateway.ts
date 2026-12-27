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
  wsUrl: string;
  sdpUrl: string;
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Security-hardened loopback HTTP + WebSocket + WebRTC SDP proxy gateway.
 * - Binds strictly to 127.0.0.1 on an ephemeral port (0).
 * - Requires a 256-bit per-run token on HTTP, WS upgrade, and WebRTC SDP endpoints.
 * - Rejects non-loopback Host/Origin headers (prevents DNS rebinding & cross-site hijacking).
 * - API keys never cross this boundary (StepFun WS auth & OpenAI SDP exchange run server-side).
 */
export class LocalVoiceGateway {
  private readonly controller: VoiceSessionController;
  private readonly token: string;
  private server: Server | null = null;
  private wss: WebSocketServer | null = null;
  private activeClient: WebSocket | null = null;
  private unsubOutbound: (() => void) | null = null;
  private boundPort = 0;

  constructor(controller: VoiceSessionController) {
    this.controller = controller;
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

      wss.handleUpgrade(req, socket, head, (ws) => {
        this.attachClient(ws);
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
      // If preferred port (e.g. 18795) is busy, fall back cleanly to an ephemeral port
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
      this.sendToClient(msg);
    });

    const info = this.getInfo();
    this.controller.setCapsuleUrl(info.capsuleUrl);
    return info;
  }

  getInfo(): LocalVoiceGatewayInfo {
    const capsuleUrl = `http://127.0.0.1:${this.boundPort}/?token=${this.token}`;
    const wsUrl = `ws://127.0.0.1:${this.boundPort}/ws?token=${this.token}`;
    const sdpUrl = `http://127.0.0.1:${this.boundPort}/webrtc/sdp?token=${this.token}`;
    return { port: this.boundPort, token: this.token, capsuleUrl, wsUrl, sdpUrl };
  }

  async stop(): Promise<void> {
    this.unsubOutbound?.();
    this.unsubOutbound = null;
    this.controller.setCapsuleUrl(null);
    this.controller.setCompanionConnected(false);

    if (this.activeClient) {
      try {
        this.activeClient.close(1000, "gateway_shutdown");
        this.activeClient.terminate();
      } catch {
        // ignore
      }
      this.activeClient = null;
    }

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

    const tokenParam = parsed.searchParams.get("token") ?? "";
    if (!constantTimeEquals(tokenParam, this.token)) {
      res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Unauthorized: invalid StepVoice session token");
      return;
    }

    if (parsed.pathname === "/webrtc/sdp" && req.method === "POST") {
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
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy":
          "default-src 'self'; script-src 'self' 'unsafe-inline' blob:; worker-src blob:; style-src 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:* ws://localhost:*;",
      });
      res.end(html);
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

  private attachClient(ws: WebSocket): void {
    if (this.activeClient && this.activeClient.readyState === this.activeClient.OPEN) {
      try {
        this.activeClient.close(1000, "replaced_by_new_capsule");
      } catch {
        // ignore
      }
    }
    this.activeClient = ws;
    this.controller.setCompanionConnected(true);

    ws.on("message", (raw) => {
      try {
        const text = typeof raw === "string" ? raw : raw.toString("utf8");
        const msg = JSON.parse(text) as CompanionToGatewayMessage;
        this.controller.handleCompanionMessage(msg);
      } catch {
        // ignore malformed companion frames
      }
    });

    ws.on("close", () => {
      if (this.activeClient === ws) {
        this.activeClient = null;
        this.controller.setCompanionConnected(false);
      }
    });
  }

  private sendToClient(msg: GatewayToCompanionMessage): void {
    const client = this.activeClient;
    if (!client || client.readyState !== client.OPEN) return;
    try {
      client.send(JSON.stringify(msg));
    } catch {
      // ignore closed socket races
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
