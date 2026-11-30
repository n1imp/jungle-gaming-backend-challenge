import { expect, test } from "bun:test";
import { OperationalTelemetry } from "../../src/shared/infrastructure/observability/operational-telemetry";
import { findLockRetrySnapshot } from "../integration/runtime/support";

const correlationId = "lock-retry-request";

function apiStream() {
  const logs: Record<string, unknown>[] = [];
  const telemetry = new OperationalTelemetry("api", line => logs.push(JSON.parse(line)));
  telemetry.observe({ event: "lock_conflict", sqlstate_class: "55P03" });
  telemetry.flush();
  return { logs, telemetry };
}

test("waits for a fresh snapshot after the lock retry response", () => {
  const { logs, telemetry } = apiStream();
  telemetry.observe({ event: "retry", component: "sql", reason: "55P03", attempt: 2 });
  telemetry.flush();
  const observedResponseAt = logs.length;
  // The client has received the response while the actor's stdout is still buffered.
  telemetry.flush();
  telemetry.log({ event: "http_request", outcome: "success", correlationId });
  expect(findLockRetrySnapshot(logs, observedResponseAt, correlationId)).toBeUndefined();
  telemetry.flush();
  expect(findLockRetrySnapshot(logs, observedResponseAt, correlationId)).toBe(logs.at(-1));
});

test("rejects a completed response with no SQL retry", () => {
  const { logs, telemetry } = apiStream();
  telemetry.log({ event: "http_request", outcome: "success", correlationId });
  const observedResponseAt = logs.length;
  telemetry.flush();
  expect(findLockRetrySnapshot(logs, observedResponseAt, correlationId)).toBeUndefined();
});

test("rejects extra SQL retries despite an earlier snapshot with exactly one", () => {
  const { logs, telemetry } = apiStream();
  telemetry.observe({ event: "retry", component: "sql", reason: "55P03", attempt: 2 });
  telemetry.flush();
  telemetry.observe({ event: "retry", component: "sql", reason: "55P03", attempt: 3 });
  telemetry.log({ event: "http_request", outcome: "success", correlationId });
  const observedResponseAt = logs.length;
  telemetry.flush();
  expect(findLockRetrySnapshot(logs, observedResponseAt, correlationId)).toBeUndefined();
});
