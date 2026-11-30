import { readRuntimeConfig, type RuntimeConfig } from "./bootstrap/runtime-config";
import { runRuntime } from "./bootstrap/runtime";

let config: RuntimeConfig | undefined;
try {
  config = readRuntimeConfig(process.argv.slice(2), process.env);
} catch (error) {
  // readRuntimeConfig constructs only finite error codes and never includes input.
  console.error(JSON.stringify({ event: "configuration_error", code: error instanceof Error ? error.message : "INVALID_CONFIG" }));
  process.exitCode = 64;
}
if (config) await runRuntime(config);
