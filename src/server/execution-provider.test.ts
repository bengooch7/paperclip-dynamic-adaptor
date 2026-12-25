import { describe, expect, it } from "vitest";
import { resolveExecutionBiller, resolveExecutionProvider } from "./execution-provider.js";

describe("resolveExecutionProvider", () => {
  it("labels local, openrouter, and xai runs", () => {
    expect(resolveExecutionProvider({ providerKind: "local", providerId: "local" })).toBe("local");
    expect(resolveExecutionProvider({ providerId: "openrouter" })).toBe("openrouter");
    expect(resolveExecutionProvider({ env: { GROK_MODELS_BASE_URL: "https://openrouter.ai/api/v1" } })).toBe("openrouter");
    expect(resolveExecutionProvider({ env: { GROK_MODELS_BASE_URL: "http://127.0.0.1:8080/v1" } })).toBe("local");
    expect(resolveExecutionProvider({ env: { XAI_API_KEY: "k" } })).toBe("xai");
    expect(resolveExecutionProvider({ env: { OPENROUTER_API_KEY: "test" } })).toBe("xai");
    expect(resolveExecutionBiller("xai", "subscription")).toBe("grok");
    expect(resolveExecutionBiller("xai", "api")).toBe("xai");
    expect(resolveExecutionBiller("local", "api")).toBe("local");
    expect(resolveExecutionBiller("openrouter", "api")).toBe("openrouter");
  });
});
