import { localSqsEndpoint } from "../messaging/infrastructure/sqs/local-sqs";
import type { RuntimeRole } from "../shared/application/operational-observer";
import { databaseUrl } from "../shared/infrastructure/persistence/database-config";

const roles: readonly RuntimeRole[] = ["api", "sqs-consumer", "reference-worker", "outbox-publisher"];
type Env = Readonly<Record<string, string | undefined>>;
type Common = Readonly<{ runtimeUrl: string; sqsEndpoint: string; graceMs: number; observeShared: boolean }>;
export type RuntimeConfig = Common & (Readonly<{ role: "api"; port: number }> |
  Readonly<{ role: Exclude<RuntimeRole, "api">; slots: number }>);

function integer(value: string | undefined, fallback: number, min: number, max: number, code: string): number {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isInteger(number) || number < min || number > max) {
    throw new Error(code);
  }
  return number;
}

export function readRuntimeConfig(args: readonly string[], env: Env): RuntimeConfig {
  const role = roles.find(value => value === args[0]);
  if (args.length !== 1 || !role) throw new Error("INVALID_ROLE");

  let runtimeUrl: string;
  try {
    const url = new URL(databaseUrl("runtime", env));
    if (url.hostname !== "127.0.0.1" || !url.port || !url.pathname.slice(1) || url.search || url.hash) {
      throw new Error("Invalid loopback URL");
    }
    runtimeUrl = url.toString();
  } catch {
    throw new Error("INVALID_DATABASE_URL");
  }
  let sqsEndpoint: string;
  try { sqsEndpoint = localSqsEndpoint(env.JUNGLE_SQS_ENDPOINT ?? ""); } catch {
    throw new Error("INVALID_SQS_ENDPOINT");
  }
  const graceMs = integer(env.JUNGLE_SHUTDOWN_GRACE_MS, 45_000, 1, 45_000, "INVALID_SHUTDOWN_GRACE");
  const observer = env.JUNGLE_OBSERVE_SHARED;
  if (observer !== undefined && observer !== "0" && observer !== "1") throw new Error("INVALID_SHARED_OBSERVER");
  const observeShared = observer === "1";
  if (observeShared && role !== "sqs-consumer" && role !== "outbox-publisher") throw new Error("INVALID_SHARED_OBSERVER");
  const common = { runtimeUrl, sqsEndpoint, graceMs, observeShared };
  if (role === "api") return { ...common, role, port: integer(env.JUNGLE_HTTP_PORT, 3000, 0, 65535, "INVALID_HTTP_PORT") };
  return { ...common, role, slots: integer(env.JUNGLE_WORKER_SLOTS, 4, 1, role === "reference-worker" ? 64 : 4, "INVALID_WORKER_SLOTS") };
}
