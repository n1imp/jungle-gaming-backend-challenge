import { expect, test } from "bun:test";
import { readRuntimeConfig } from "../../src/bootstrap/runtime-config";
import { OperationalTelemetry } from "../../src/shared/infrastructure/observability/operational-telemetry";

const environment = {
  JUNGLE_DB_RUNTIME_URL: "postgresql://jungle_runtime:private-fixture@127.0.0.1:4011/jungle_imp_002",
  JUNGLE_SQS_ENDPOINT: "http://127.0.0.1:4012",
};

test("validates one explicit role and only its supported settings", () => {
  expect(readRuntimeConfig(["api"], { ...environment, JUNGLE_HTTP_PORT: "0" })).toMatchObject({
    role: "api", port: 0, graceMs: 45_000,
  });
  expect(readRuntimeConfig(["sqs-consumer"], { ...environment, JUNGLE_WORKER_SLOTS: "1" })).toMatchObject({
    role: "sqs-consumer", slots: 1, graceMs: 45_000,
  });
  expect(() => readRuntimeConfig([], environment)).toThrow("INVALID_ROLE");
  expect(() => readRuntimeConfig(["api", "sqs-consumer"], environment)).toThrow("INVALID_ROLE");
  expect(() => readRuntimeConfig(["api"], { ...environment, JUNGLE_HTTP_PORT: "01" })).toThrow("INVALID_HTTP_PORT");
  expect(() => readRuntimeConfig(["api"], { ...environment, JUNGLE_SQS_ENDPOINT: "https://example.com" }))
    .toThrow("INVALID_SQS_ENDPOINT");
  expect(() => readRuntimeConfig(["api"], {
    ...environment, JUNGLE_DB_RUNTIME_URL: "postgresql://jungle_runtime:test@example.com/jungle",
  })).toThrow("INVALID_DATABASE_URL");
});

test("snapshots are process-scoped and distinguish unavailable gauges from zero", () => {
  const output: string[] = [];
  const telemetry = new OperationalTelemetry("sqs-consumer", line => output.push(line));
  telemetry.observe({ event: "poison", classification: "invalid_envelope" });
  telemetry.observe({ event: "duration", component: "delivery", outcome: "permanent", seconds: 0.12 });
  telemetry.shared("broker", null);
  expect(telemetry.snapshot().gauges).toEqual({ broker: null });
  telemetry.shared("broker", { dlq_messages_visible: 0 });
  expect(telemetry.snapshot()).toMatchObject({
    gauges: { broker: { dlq_messages_visible: 0 } },
    counters: [{ name: "poison_messages_total", value: "1" }],
    histograms: [{ count: "1", sum: 0.12 }],
  });
  telemetry.flush();
  expect(output.map(line => JSON.parse(line).event)).toEqual(["poison", "metrics_snapshot"]);
  expect(new OperationalTelemetry("sqs-consumer", () => {}).snapshot().processSeries)
    .not.toBe(telemetry.snapshot().processSeries);
});
