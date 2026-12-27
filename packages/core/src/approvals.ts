import { randomBytes } from "node:crypto";
import type { HostDecisionRequest, PendingApprovalSummary } from "@stepvoice/protocol";

const MAX_VOICE_OPTIONS = 20;
const MAX_OPTION_LENGTH = 200;
const MAX_TITLE_LENGTH = 200;
const MAX_MESSAGE_LENGTH = 8000;

interface ActiveDecision {
  summary: PendingApprovalSummary;
  request: HostDecisionRequest;
  resolved: boolean;
  cleanup: () => void;
}

export type MirrorDecisionResult =
  | { mirrored: true; summary: PendingApprovalSummary }
  | { mirrored: false; reason: "already_aborted" | "too_large" };

export type ResolveApprovalResult =
  | { ok: true; chosenOption: string }
  | { ok: false; reason: "unknown_or_expired" | "invalid_choice_index" };

/**
 * First-Wins approval mirror aligned with Step Code's lark-connection security model.
 * - Rejects oversized approval prompts so users never blind-approve huge diffs by voice.
 * - Issues one-time random tokens revoked immediately once terminal or voice picks an option.
 */
export class ApprovalManager {
  private active: ActiveDecision | null = null;
  private readonly onChanged: (summary: PendingApprovalSummary | null) => void;

  constructor(onChanged: (summary: PendingApprovalSummary | null) => void) {
    this.onChanged = onChanged;
  }

  getActive(): PendingApprovalSummary | null {
    return this.active && !this.active.resolved ? this.active.summary : null;
  }

  mirror(request: HostDecisionRequest): MirrorDecisionResult {
    if (request.signal.aborted) {
      return { mirrored: false, reason: "already_aborted" };
    }
    if (
      request.options.length === 0 ||
      request.options.length > MAX_VOICE_OPTIONS ||
      request.title.length > MAX_TITLE_LENGTH ||
      (request.message?.length ?? 0) > MAX_MESSAGE_LENGTH ||
      request.options.some((opt) => opt.length > MAX_OPTION_LENGTH)
    ) {
      return { mirrored: false, reason: "too_large" };
    }

    this.clearCurrent();

    const token = randomBytes(12).toString("hex");
    const summary: PendingApprovalSummary = {
      token,
      title: request.title,
      message: request.message ?? "",
      options: [...request.options],
      createdAt: Date.now(),
    };

    const onAbort = () => {
      if (this.active?.summary.token === token) {
        this.active.resolved = true;
        this.active = null;
        this.onChanged(null);
      }
    };

    request.signal.addEventListener("abort", onAbort, { once: true });

    this.active = {
      summary,
      request,
      resolved: false,
      cleanup: () => request.signal.removeEventListener("abort", onAbort),
    };

    this.onChanged(summary);
    return { mirrored: true, summary };
  }

  resolve(token: string, choiceIndex: number): ResolveApprovalResult {
    const current = this.active;
    if (!current || current.resolved || current.summary.token !== token || current.request.signal.aborted) {
      return { ok: false, reason: "unknown_or_expired" };
    }
    const chosen = current.summary.options[choiceIndex];
    if (chosen === undefined) {
      return { ok: false, reason: "invalid_choice_index" };
    }

    current.resolved = true;
    current.cleanup();
    this.active = null;
    this.onChanged(null);
    current.request.choose(chosen);
    return { ok: true, chosenOption: chosen };
  }

  clearCurrent(): void {
    if (!this.active) return;
    this.active.resolved = true;
    this.active.cleanup();
    this.active = null;
    this.onChanged(null);
  }
}
