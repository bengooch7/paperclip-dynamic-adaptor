import { pathToFileURL } from "node:url";
import { definePlugin, runWorker, type PluginContext } from "@paperclipai/plugin-sdk";
import { DEFAULT_INFERENCE_STATE_DIR } from "../../src/router/inference-state.js";
import { handleSeatsApiRequest, validatePluginConfigShape } from "./seats-api.js";

export interface SeatWorkerOptions {
  /** Test-only constructor override. Production workers always use DEFAULT_INFERENCE_STATE_DIR. */
  stateDir?: string;
}

export function createSeatWorkerPlugin(options: SeatWorkerOptions = {}) {
  const fixedStateDir = options.stateDir ?? DEFAULT_INFERENCE_STATE_DIR;
  let pluginCtx: PluginContext | null = null;

  return definePlugin({
    multiCompanyConfig: true,
    async setup(ctx) {
      pluginCtx = ctx;
      ctx.logger.info("Inference Seat Ladder plugin ready", { stateDir: fixedStateDir });
    },
    async onValidateConfig(config) {
      return validatePluginConfigShape(config);
    },
    async onConfigChanged() {
      // Config is read per request via ctx.config.get(companyId).
    },
    async onHealth() {
      return { status: "ok" };
    },
    async onApiRequest(input) {
      return handleSeatsApiRequest(input, {
        stateDir: fixedStateDir,
        getConfig: async (companyId) => {
          if (!pluginCtx) return {};
          return pluginCtx.config.get(companyId);
        },
      });
    },
  });
}

const plugin = createSeatWorkerPlugin();
export default plugin;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runWorker(plugin, import.meta.url);
}
