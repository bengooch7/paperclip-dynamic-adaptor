import fs from "node:fs";
import path from "node:path";
import { validateAdapterLoginCapability } from "@paperclipai/adapter-utils";
import { afterEach, describe, expect, it } from "vitest";
import { GROK_DYNAMIC_ADAPTER_TYPE, createServerAdapter } from "./plugin.js";

describe("createServerAdapter plugin entrypoint", () => {
  const savedEnv = process.env.PAPERCLIP_DYNAMIC_ADAPTER_TYPE;

  afterEach(() => {
    if (savedEnv === undefined) delete process.env.PAPERCLIP_DYNAMIC_ADAPTER_TYPE;
    else process.env.PAPERCLIP_DYNAMIC_ADAPTER_TYPE = savedEnv;
  });

  it("returns a valid Paperclip server adapter defaulting to grok_dynamic", () => {
    delete process.env.PAPERCLIP_DYNAMIC_ADAPTER_TYPE;
    const adapter = createServerAdapter();

    expect(adapter.type).toBe(GROK_DYNAMIC_ADAPTER_TYPE);
    expect(adapter.type).toBe("grok_dynamic");
    expect(typeof adapter.execute).toBe("function");
    expect(typeof adapter.testEnvironment).toBe("function");
    expect(typeof adapter.listSkills).toBe("function");
    expect(typeof adapter.syncSkills).toBe("function");
    expect(adapter.sessionCodec).toBeDefined();
    expect(Array.isArray(adapter.models)).toBe(true);
    expect(typeof adapter.agentConfigurationDoc).toBe("string");
    expect(() => validateAdapterLoginCapability(adapter)).not.toThrow();

    expect(adapter.getRuntimeCommandSpec()).toEqual({
      command: "grok",
      detectCommand: "grok",
      installCommand: null,
    });
    expect(adapter.getRuntimeCommandSpec({ command: "  custom-grok  " })).toEqual({
      command: "custom-grok",
      detectCommand: "custom-grok",
      installCommand: null,
    });
  });

  it("honors options.type and PAPERCLIP_DYNAMIC_ADAPTER_TYPE overrides", () => {
    process.env.PAPERCLIP_DYNAMIC_ADAPTER_TYPE = "grok_env_override";
    expect(createServerAdapter().type).toBe("grok_env_override");
    expect(createServerAdapter({ type: "  grok_explicit  " }).type).toBe("grok_explicit");
  });

  it("points package.json root import to plugin.js and browser export to index.js", () => {
    const pkgPath = path.resolve(import.meta.dirname, "../../package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      exports: { ".": { import: string; browser: string } };
    };
    expect(pkg.exports["."].import).toBe("./dist/server/plugin.js");
    expect(pkg.exports["."].browser).toBe("./dist/index.js");
  });
});
