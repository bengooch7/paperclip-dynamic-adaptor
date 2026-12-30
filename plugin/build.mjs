import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { createPluginBundlerPresets } from "@paperclipai/plugin-sdk";

const pluginRoot = path.dirname(fileURLToPath(import.meta.url));
const presets = createPluginBundlerPresets({
  pluginRoot,
  outdir: path.join(pluginRoot, "dist"),
  manifestEntry: path.join(pluginRoot, "src/manifest.ts"),
  workerEntry: path.join(pluginRoot, "src/worker.ts"),
  uiEntry: path.join(pluginRoot, "ui/index.tsx"),
  sourcemap: true,
  minify: false,
});

await build(presets.esbuild.manifest);
await build(presets.esbuild.worker);
if (presets.esbuild.ui) {
  await build({
    ...presets.esbuild.ui,
    tsconfig: path.join(pluginRoot, "tsconfig.json"),
    jsx: "automatic",
  });
}
