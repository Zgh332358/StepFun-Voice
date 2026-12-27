import {
  DEFAULT_OPENAI_API_BASE,
  DEFAULT_STEPFUN_MODEL,
  DEFAULT_STEPFUN_WS_URL,
  type ProviderKind,
  type ResolvedProviderAuth,
} from "@stepvoice/protocol";

export interface ModelRegistryLike {
  getProviderAuth?(provider: string): Promise<
    | {
        auth?: {
          apiKey?: string;
          headers?: Record<string, string>;
          baseUrl?: string;
        };
      }
    | undefined
  >;
  getApiKeyForProvider?(provider: string): Promise<string | undefined>;
  getProvider?(provider: string): { baseUrl?: string } | undefined;
}

/**
 * Official Step Code provider IDs in priority order:
 * 1) "step-api" — StepFun Open Platform API key provider (most direct for Realtime API)
 * 2) "step"     — Step Plan OAuth subscription login
 * 3) "stepfun"  — Custom/aliased StepFun provider in models.json
 */
export const STEP_CODE_STEPFUN_PROVIDER_IDS = ["step-api", "step", "stepfun"] as const;
export const STEP_CODE_OPENAI_PROVIDER_IDS = ["openai", "openai-codex"] as const;

function extractBearer(headers?: Record<string, string>): string | undefined {
  if (!headers) return undefined;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization" && v) {
      const m = v.trim().match(/^Bearer\s+(.+)$/i);
      return m ? m[1]?.trim() : v.trim();
    }
  }
  return undefined;
}

async function resolveFromRegistry(
  registry: ModelRegistryLike | undefined,
  providerIds: readonly string[],
): Promise<ResolvedProviderAuth | null> {
  if (!registry) return null;
  for (const providerId of providerIds) {
    try {
      const result = await registry.getProviderAuth?.(providerId);
      const auth = result?.auth;
      const key = auth?.apiKey?.trim() || extractBearer(auth?.headers);
      if (key) {
        const providerMeta = registry.getProvider?.(providerId);
        return {
          providerId,
          apiKey: key,
          baseUrl: auth?.baseUrl || providerMeta?.baseUrl,
          headers: auth?.headers,
          source: "stepcode-registry",
        };
      }
      const fallbackKey = (await registry.getApiKeyForProvider?.(providerId))?.trim();
      if (fallbackKey) {
        const providerMeta = registry.getProvider?.(providerId);
        return {
          providerId,
          apiKey: fallbackKey,
          baseUrl: providerMeta?.baseUrl,
          source: "stepcode-registry",
        };
      }
    } catch {
      // Try next registered provider ID
    }
  }
  return null;
}

/**
 * Resolve StepFun credentials with zero manual config when already logged into Step Code.
 * Priority: explicit override > env vars > Step Code ModelRegistry ("step-api" -> "step" -> "stepfun").
 */
export async function resolveStepFunAuth(
  options: {
    overrideApiKey?: string;
    env?: NodeJS.ProcessEnv;
    modelRegistry?: ModelRegistryLike;
  } = {},
): Promise<ResolvedProviderAuth | null> {
  const explicit = options.overrideApiKey?.trim();
  if (explicit) {
    return { providerId: "explicit", apiKey: explicit, source: "explicit" };
  }

  const env = options.env ?? process.env;
  const envKey = (env.STEPVOICE_API_KEY || env.STEPFUN_API_KEY || env.STEP_API_KEY || "").trim();
  if (envKey) {
    return {
      providerId: "env",
      apiKey: envKey,
      baseUrl: env.STEPVOICE_WS_URL || env.STEPFUN_BASE_URL || undefined,
      source: "env",
    };
  }

  return resolveFromRegistry(options.modelRegistry, STEP_CODE_STEPFUN_PROVIDER_IDS);
}

/**
 * Resolve OpenAI credentials for OpenAI Realtime (`gpt-realtime`) and Live (`gpt-live-1.2`).
 * Priority: explicit override > OPENAI_API_KEY > Step Code ModelRegistry ("openai" -> "openai-codex").
 */
export async function resolveOpenAIAuth(
  options: {
    overrideApiKey?: string;
    env?: NodeJS.ProcessEnv;
    modelRegistry?: ModelRegistryLike;
  } = {},
): Promise<ResolvedProviderAuth | null> {
  const explicit = options.overrideApiKey?.trim();
  if (explicit) {
    return { providerId: "explicit", apiKey: explicit, source: "explicit" };
  }

  const env = options.env ?? process.env;
  const envKey = (env.STEPVOICE_OPENAI_API_KEY || env.OPENAI_API_KEY || "").trim();
  if (envKey) {
    return {
      providerId: "env-openai",
      apiKey: envKey,
      baseUrl: env.OPENAI_BASE_URL || DEFAULT_OPENAI_API_BASE,
      source: "env",
    };
  }

  return resolveFromRegistry(options.modelRegistry, STEP_CODE_OPENAI_PROVIDER_IDS);
}

/**
 * Resolve local/self-hosted OpenAI-Realtime-compatible endpoint (e.g. Hugging Face speech-to-speech).
 */
export async function resolveCompatAuth(
  options: {
    overrideApiKey?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<ResolvedProviderAuth | null> {
  const env = options.env ?? process.env;
  const wsUrl = (env.STEPVOICE_COMPAT_WS_URL || "").trim();
  if (!wsUrl) return null;
  const apiKey = (options.overrideApiKey || env.STEPVOICE_COMPAT_API_KEY || "local-no-auth").trim();
  return {
    providerId: "compat",
    apiKey,
    baseUrl: wsUrl,
    source: options.overrideApiKey ? "explicit" : "env",
  };
}

/** Unified provider auth resolver for StepFun, OpenAI Realtime/Live, and Local/Compat engines. */
export async function resolveAuthForProvider(
  provider: ProviderKind,
  options: {
    overrideApiKey?: string;
    env?: NodeJS.ProcessEnv;
    modelRegistry?: ModelRegistryLike;
  } = {},
): Promise<ResolvedProviderAuth | null> {
  if (provider === "mock") {
    return { providerId: "mock", apiKey: "mock", source: "explicit" };
  }
  if (provider === "openai" || provider === "openai-live") {
    return resolveOpenAIAuth(options);
  }
  if (provider === "compat") {
    return resolveCompatAuth(options);
  }
  return resolveStepFunAuth(options);
}

/**
 * Derive StepFun Realtime WebSocket endpoint from an explicit wsUrl or Step Code provider baseUrl.
 */
export function deriveStepFunRealtimeWsUrl(options: {
  wsUrl?: string;
  baseUrl?: string;
  model?: string;
}): string {
  const model = (options.model || DEFAULT_STEPFUN_MODEL).trim();
  let endpoint = options.wsUrl?.trim();

  if (!endpoint && options.baseUrl?.trim()) {
    try {
      const parsed = new URL(options.baseUrl.trim());
      if (parsed.protocol === "http:") parsed.protocol = "ws:";
      else if (parsed.protocol === "https:") parsed.protocol = "wss:";

      const cleanPath = parsed.pathname.replace(/\/+$/, "");
      if (cleanPath.endsWith("/realtime")) {
        parsed.pathname = cleanPath;
      } else if (cleanPath.endsWith("/v1")) {
        parsed.pathname = `${cleanPath}/realtime`;
      } else if (cleanPath === "" || cleanPath === "/") {
        parsed.pathname = "/v1/realtime";
      } else {
        parsed.pathname = `${cleanPath}/realtime`;
      }
      endpoint = parsed.toString();
    } catch {
      endpoint = DEFAULT_STEPFUN_WS_URL;
    }
  }

  if (!endpoint) {
    endpoint = DEFAULT_STEPFUN_WS_URL;
  }

  const finalUrl = new URL(endpoint);
  if (!finalUrl.searchParams.has("model")) {
    finalUrl.searchParams.set("model", model);
  }
  return finalUrl.toString();
}

export function deriveOpenAIEndpoints(baseUrl?: string): {
  realtimeCallsUrl: string;
  liveSessionsUrl: string;
  liveConnectionsUrl: string;
} {
  const raw = (baseUrl?.trim() || DEFAULT_OPENAI_API_BASE).replace(/\/+$/, "");
  const v1Base = raw.endsWith("/v1") ? raw : `${raw}/v1`;
  return {
    realtimeCallsUrl: `${v1Base}/realtime/calls`,
    liveSessionsUrl: `${v1Base}/live/sessions`,
    liveConnectionsUrl: `${v1Base}/live/connections`,
  };
}
