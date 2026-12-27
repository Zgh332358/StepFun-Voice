import { basename } from "node:path";

export const MAX_TOOL_OUTPUT_BYTES = 24 * 1024;
export const MAX_SPOKEN_SUMMARY_BYTES = 1500;

const ANSI_RE = /\u001b\[[0-9;]*[a-zA-Z]/g;
const CODE_FENCE_RE = /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g;
const PATH_RE = /(?:[A-Za-z]:\\|\/)?(?:[\w.-]+[\\/]){2,}([\w.-]+\.[a-zA-Z0-9]{1,8})/g;

/**
 * Truncate text safely on UTF-8 code-point boundaries using binary search
 * so byte length never exceeds maxBytes.
 */
export function boundUtf8Bytes(text: string, maxBytes: number, suffix = "…[已截断]"): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (maxBytes <= suffixBytes) {
    return suffix.slice(0, Math.max(0, maxBytes));
  }
  const budget = maxBytes - suffixBytes;
  const chars = Array.from(text);
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const slice = chars.slice(0, mid).join("");
    if (Buffer.byteLength(slice, "utf8") <= budget) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return chars.slice(0, low).join("") + suffix;
}

export interface DistilledSummary {
  spoken: string;
  codeBlocksRemoved: number;
  errorLines: string[];
  rawCharCount: number;
}

export interface ProgressTrackerOptions {
  initialQuietMs?: number;
  minCategoryGapMs?: number;
  heartbeatMs?: number;
  now?: () => number;
}

/**
 * Transforms dense coding-agent Markdown/diff/tool output into concise,
 * speech-friendly summaries while throttling tool progress announcements.
 */
export class SpokenWordDistiller {
  private readonly initialQuietMs: number;
  private readonly minCategoryGapMs: number;
  private readonly heartbeatMs: number;
  private readonly now: () => number;

  private turnStartedAt = 0;
  private lastAnnouncedAt = 0;
  private lastCategory = "";
  private lastReplyRaw = "";
  private lastDistilled: DistilledSummary = {
    spoken: "",
    codeBlocksRemoved: 0,
    errorLines: [],
    rawCharCount: 0,
  };

  constructor(options: ProgressTrackerOptions = {}) {
    this.initialQuietMs = options.initialQuietMs ?? 4000;
    this.minCategoryGapMs = options.minCategoryGapMs ?? 5000;
    this.heartbeatMs = options.heartbeatMs ?? 15000;
    this.now = options.now ?? (() => Date.now());
  }

  beginTurn(): void {
    this.turnStartedAt = this.now();
    this.lastAnnouncedAt = 0;
    this.lastCategory = "";
  }

  recordFinalReply(markdown: string): DistilledSummary {
    this.lastReplyRaw = markdown;
    this.lastDistilled = this.distillMarkdown(markdown);
    return this.lastDistilled;
  }

  getLastSummary(detail: "diff_stat" | "errors" | "last_reply" = "last_reply"): string {
    if (!this.lastReplyRaw) return "暂无已完成的 Step Code 输出。";
    if (detail === "errors") {
      if (this.lastDistilled.errorLines.length === 0) {
        return "最近一次输出中未检测到明显报错行。";
      }
      return boundUtf8Bytes(
        `关键报错摘录：${this.lastDistilled.errorLines.slice(0, 3).join("；")}`,
        MAX_SPOKEN_SUMMARY_BYTES,
      );
    }
    if (detail === "diff_stat") {
      const files = new Set<string>();
      for (const match of this.lastReplyRaw.matchAll(PATH_RE)) {
        if (match[1]) files.add(match[1]);
      }
      const list = Array.from(files).slice(0, 6);
      const filePart = list.length > 0 ? `涉及文件：${list.join("、")}` : "未提取到明确文件列表";
      return boundUtf8Bytes(
        `${filePart}；输出包含 ${this.lastDistilled.codeBlocksRemoved} 段代码修改。`,
        MAX_SPOKEN_SUMMARY_BYTES,
      );
    }
    return this.lastDistilled.spoken;
  }

  /**
   * Decide whether a tool execution event should trigger a lightweight spoken progress pulse.
   * Returns a concise spoken status sentence or null if throttled.
   */
  maybeEmitToolPulse(toolName: string): string | null {
    const t = this.now();
    if (this.turnStartedAt === 0) this.turnStartedAt = t;
    const sinceStart = t - this.turnStartedAt;
    if (sinceStart < this.initialQuietMs) return null;

    const category = this.categorizeTool(toolName);
    const sinceLast = this.lastAnnouncedAt > 0 ? t - this.lastAnnouncedAt : Number.POSITIVE_INFINITY;

    if (category !== this.lastCategory && sinceLast >= this.minCategoryGapMs) {
      this.lastCategory = category;
      this.lastAnnouncedAt = t;
      return this.describeCategory(category, toolName);
    }
    if (sinceLast >= this.heartbeatMs) {
      this.lastAnnouncedAt = t;
      return `Step Code 仍在处理：${this.describeCategory(category, toolName)}`;
    }
    return null;
  }

  distillMarkdown(raw: string): DistilledSummary {
    const cleaned = raw.replace(ANSI_RE, "").trim();
    let codeBlocksRemoved = 0;

    // Extract salient error lines before stripping
    const errorLines = cleaned
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /(?:^|\b)(error|failed|exception|assert|traceback|SyntaxError|TypeError)/i.test(l))
      .map((l) => l.replace(PATH_RE, "$1"))
      .slice(0, 5);

    const noCode = cleaned.replace(CODE_FENCE_RE, (_full, lang: string, body: string) => {
      codeBlocksRemoved++;
      const lines = body.trim() ? body.trim().split(/\r?\n/).length : 0;
      const langLabel = lang ? `${lang} ` : "";
      return `（此处省略 ${lines} 行${langLabel}代码）`;
    });

    const compact = noCode
      // Shorten deep filesystem paths to basenames
      .replace(PATH_RE, (_m, file: string) => basename(file))
      // Strip markdown formatting symbols
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/^\s*[-*+]\s+/gm, "")
      .replace(/\n{2,}/g, "。")
      .replace(/\r?\n/g, " ")
      .replace(/\s{2,}/g, " ")
      .replace(/。{2,}/g, "。")
      .trim();

    const spoken = boundUtf8Bytes(
      compact || (codeBlocksRemoved > 0 ? `已完成 ${codeBlocksRemoved} 段代码变更。` : "任务已结束。"),
      MAX_SPOKEN_SUMMARY_BYTES,
    );

    return {
      spoken,
      codeBlocksRemoved,
      errorLines,
      rawCharCount: raw.length,
    };
  }

  private categorizeTool(toolName: string): string {
    const lower = toolName.toLowerCase();
    if (/(read|grep|find|ls|search|glob)/.test(lower)) return "inspect";
    if (/(edit|write|patch|create|delete)/.test(lower)) return "edit";
    if (/(bash|shell|exec|powershell|run|test)/.test(lower)) return "run";
    return "other";
  }

  private describeCategory(category: string, toolName: string): string {
    switch (category) {
      case "inspect":
        return "正在检索和阅读相关代码";
      case "edit":
        return "正在修改代码文件";
      case "run":
        return "正在运行命令或测试";
      default:
        return `正在调用工具 ${toolName}`;
    }
  }
}

/**
 * Bound serialized JSON tool output to fit safely inside the realtime tool budget.
 */
export function boundToolOutputJson(payload: unknown, maxBytes = MAX_TOOL_OUTPUT_BYTES): string {
  const json = JSON.stringify(payload);
  if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;
  return JSON.stringify({
    truncated: true,
    summary: boundUtf8Bytes(json, Math.max(256, maxBytes - 128)),
  });
}
