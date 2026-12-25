export type ExecutionProvider = "local" | "openrouter" | "xai";

function envValue(env: Record<string, string | undefined>, key: string): string {
  const raw = env[key];
  return typeof raw === "string" ? raw.trim() : "";
}

function looksLikeOpenRouter(value: string): boolean {
  return /openrouter\.ai/i.test(value) || /^openrouter\b/i.test(value);
}

function looksLikeXai(value: string): boolean {
  return /(^|\.)x\.ai\b/i.test(value) || /api\.x\.ai/i.test(value);
}

/**
 * Resolve the Paperclip cost_events provider for a completed adapter run.
 * Local and OpenRouter routes must not be labeled xai.
 */
export function resolveExecutionProvider(input: {
  providerKind?: string | null;
  providerId?: string | null;
  env?: Record<string, string | undefined>;
  model?: string | null;
}): ExecutionProvider {
  const kind = (input.providerKind ?? "").trim().toLowerCase();
  const providerId = (input.providerId ?? "").trim().toLowerCase();
  const env = input.env ?? {};
  const model = (input.model ?? "").trim();

  if (kind === "local" || providerId === "local") return "local";
  if (providerId === "openrouter" || providerId.includes("openrouter") || kind === "openrouter") {
    return "openrouter";
  }

  const envKind = envValue(env, "PAPERCLIP_DYNAMIC_ROUTER_PROVIDER_KIND").toLowerCase();
  const envProvider = envValue(env, "PAPERCLIP_DYNAMIC_ROUTER_PROVIDER").toLowerCase();
  if (envKind === "local" || envProvider === "local") return "local";
  if (envProvider === "openrouter" || envProvider.includes("openrouter") || envKind === "openrouter") {
    return "openrouter";
  }

  const endpoints = [
    envValue(env, "GROK_MODELS_BASE_URL"),
    envValue(env, "OPENAI_BASE_URL"),
    envValue(env, "OPENROUTER_BASE_URL"),
    envValue(env, "PAPERCLIP_DYNAMIC_ROUTER_ENDPOINT"),
  ].filter(Boolean);

  if (endpoints.some(looksLikeOpenRouter) || looksLikeOpenRouter(model) || envValue(env, "OPENROUTER_API_KEY")) {
    if (endpoints.some(looksLikeOpenRouter) || looksLikeOpenRouter(model) || (!envValue(env, "XAI_API_KEY") && envValue(env, "OPENROUTER_API_KEY"))) {
      return "openrouter";
    }
  }

  if (endpoints.some((endpoint) => endpoint && !looksLikeXai(endpoint) && !looksLikeOpenRouter(endpoint))) {
    return "local";
  }

  return "xai";
}

export function resolveExecutionBiller(
  provider: ExecutionProvider,
  billingType: "api" | "subscription",
): string {
  if (provider === "local") return "local";
  if (provider === "openrouter") return "openrouter";
  return billingType === "api" ? "xai" : "grok";
}
