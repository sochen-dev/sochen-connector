import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["test/**/*.test.ts"], testTimeout: 30_000, hookTimeout: 30_000, env: { NODE_ENV: "test", OPENUI_TELEMETRY_DISABLED: "1", DO_NOT_TRACK: "1" } },
});
