import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { runRuntime } from "../../../src/bootstrap/runtime";
import { readRuntimeConfig } from "../../../src/bootstrap/runtime-config";

const dir = process.env.JUNGLE_RUNTIME_FIXTURE_BARRIER;
const mode = process.env.JUNGLE_RUNTIME_FIXTURE_MODE;
const project = process.env.JUNGLE_RUNTIME_PROJECT;
if (!dir || !/^\/tmp\/jungle-imp007-actors-[^/]+\//.test(dir) ||
    !/^jungle-imp-007-[a-f0-9]{16}$/.test(project ?? "") ||
    (mode !== "consumer" && mode !== "publisher")) throw new Error("Expected a disposable runtime fixture");

let commits = 0;
let arrivedAt: number | undefined;
let failedAt: number | undefined;
await runRuntime(readRuntimeConfig(process.argv.slice(2), process.env), async (verb, finish) => {
  if (verb !== "COMMIT" || ++commits !== (mode === "consumer" ? 1 : 2)) {
    await finish();
    return;
  }
  if (mode === "publisher") await finish();
  arrivedAt = performance.now();
  await Bun.write(resolve(dir, "arrived"), "arrived");
  const deadline = performance.now() + 5_000;
  while (!existsSync(resolve(dir, "release"))) {
    if (performance.now() >= deadline) throw new Error("Controlled barrier expired");
    await Bun.sleep(15);
  }
  if (mode === "consumer") {
    await finish();
    failedAt = performance.now();
    throw new Error("Controlled consumer commit acknowledgment loss");
  }
});
if (arrivedAt !== undefined && failedAt !== undefined) {
  await Bun.write(resolve(dir, "timings.json"), JSON.stringify({ lowerMs: failedAt - arrivedAt, upperMs: performance.now() }));
}
