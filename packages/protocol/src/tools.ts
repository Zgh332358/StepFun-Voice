export type NarrowVoiceToolName =
  | "dispatch_task"
  | "interrupt_agent"
  | "get_workspace_status"
  | "resolve_approval"
  | "control_session"
  | "read_result_summary";

export interface RealtimeFunctionToolSpec {
  type: "function";
  name: NarrowVoiceToolName;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

export interface DispatchTaskArgs {
  prompt: string;
  mode?: "auto" | "steer" | "followUp";
}

export interface InterruptAgentArgs {
  clearQueue?: boolean;
}

export interface GetWorkspaceStatusArgs {
  scope?: "brief" | "files" | "pending";
}

export interface ResolveApprovalArgs {
  token: string;
  choiceIndex: number;
}

export interface ControlSessionArgs {
  action: "undo" | "compact" | "standby" | "mute";
}

export interface ReadResultSummaryArgs {
  detail?: "diff_stat" | "errors" | "last_reply";
}

export const NARROW_VOICE_TOOLS: readonly RealtimeFunctionToolSpec[] = [
  {
    type: "function",
    name: "dispatch_task",
    description:
      "Send a coding task, question, or mid-run steering instruction to Step Code. Never execute shell commands directly; always delegate coding work here.",
    parameters: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Clear, concise coding instruction or follow-up for Step Code.",
        },
        mode: {
          type: "string",
          enum: ["auto", "steer", "followUp"],
          description:
            "Delivery mode: 'auto' uses steer if Step Code is busy otherwise starts a new turn; 'steer' redirects an active run; 'followUp' queues after completion.",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "interrupt_agent",
    description: "Abort the currently running Step Code turn (voice equivalent of pressing Esc).",
    parameters: {
      type: "object",
      properties: {
        clearQueue: {
          type: "boolean",
          description: "Whether to also clear queued follow-up/steering messages.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "get_workspace_status",
    description:
      "Inspect Step Code's current status: active model, whether an agent turn is running, active tool name, and any pending approval dialog.",
    parameters: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["brief", "files", "pending"],
          description: "Level of detail to inspect.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "resolve_approval",
    description:
      "Resolve a pending Step Code permission/approval prompt after the user explicitly confirms by voice. Never call without explicit user confirmation.",
    parameters: {
      type: "object",
      properties: {
        token: {
          type: "string",
          description: "Exact one-time approval token provided by the approval event.",
        },
        choiceIndex: {
          type: "integer",
          minimum: 0,
          description: "Zero-based index into the pending approval options array.",
        },
      },
      required: ["token", "choiceIndex"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "control_session",
    description: "Perform a lightweight voice or session control action (standby, mute, compact, undo).",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["undo", "compact", "standby", "mute"],
          description: "Control action to apply.",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "read_result_summary",
    description:
      "Read a speech-friendly distilled summary of Step Code's latest reply, error highlights, or diff stats.",
    parameters: {
      type: "object",
      properties: {
        detail: {
          type: "string",
          enum: ["diff_stat", "errors", "last_reply"],
          description: "Which distilled summary slice to retrieve.",
        },
      },
      additionalProperties: false,
    },
  },
];
