import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
  },
  oxc: {
    // The repo tsconfig.json extends a monorepo-relative path that does not
    // resolve in this standalone checkout. Provide the transform options
    // inline so vite:oxc does not follow the broken extends chain.
    tsconfig: { compilerOptions: { target: "esnext" } },
  },
});
