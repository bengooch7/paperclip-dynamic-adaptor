import { agentConfigurationDoc, models } from "../index.js";
import { startPoolUsageRefresh } from "../pool-usage/index.js";
import { GROK_DEVICE_LOGIN_COMMAND, parseGrokDeviceLoginPrompt } from "./device-login-parse.js";
import { execute } from "./execute.js";
import { sessionCodec } from "./index.js";
import { listGrokSkills, syncGrokSkills } from "./skills.js";
import { testEnvironment } from "./test.js";

export * from "../index.js";

export const GROK_DYNAMIC_ADAPTER_TYPE = "grok_dynamic";

export interface CreateServerAdapterOptions {
  type?: string;
}

function resolveAdapterType(options?: CreateServerAdapterOptions): string {
  if (typeof options?.type === "string" && options.type.trim()) {
    return options.type.trim();
  }
  const fromEnv = process.env.PAPERCLIP_DYNAMIC_ADAPTER_TYPE;
  if (typeof fromEnv === "string" && fromEnv.trim()) {
    return fromEnv.trim();
  }
  return GROK_DYNAMIC_ADAPTER_TYPE;
}

function readConfiguredCommand(adapterConfig?: Record<string, unknown>, fallback = "grok"): string {
  const raw = adapterConfig?.command;
  return typeof raw === "string" && raw.trim() ? raw.trim() : fallback;
}

/**
 * External adapter plugin entrypoint for Paperclip's plugin loader.
 *
 * Defaults to adapter type `grok_dynamic` so it can be installed alongside the
 * built-in `grok_local` adapter during canary rollouts. Set `options.type` or
 * `PAPERCLIP_DYNAMIC_ADAPTER_TYPE` to override.
 */
export function createServerAdapter(options?: CreateServerAdapterOptions) {
  startPoolUsageRefresh();
  const adapterType = resolveAdapterType(options);
  const loginCapability = {
    panelMode: "displayed_code" as const,
    timeoutPolicy: "caller_bounded" as const,
    getCommand: () => GROK_DEVICE_LOGIN_COMMAND,
    parsePrompt: (output: string) => {
      const prompt = parseGrokDeviceLoginPrompt(output);
      return prompt ? { url: prompt.url, code: prompt.code } : null;
    },
  };

  return {
    type: adapterType,
    runtimeToolDelivery: "environment" as const,
    execute,
    testEnvironment,
    listSkills: listGrokSkills,
    syncSkills: syncGrokSkills,
    sessionCodec,
    supportsToolRefreshOnResume: true,
    models,
    supportsLocalAgentJwt: true,
    supportsInstructionsBundle: true,
    instructionsPathKey: "instructionsFilePath",
    requiresMaterializedRuntimeSkills: true,
    getRuntimeCommandSpec: (adapterConfig?: Record<string, unknown>) => {
      const command = readConfiguredCommand(adapterConfig, "grok");
      return {
        command,
        detectCommand: command,
        installCommand: null,
      };
    },
    agentConfigurationDoc,
    loginCapability,
  };
}
