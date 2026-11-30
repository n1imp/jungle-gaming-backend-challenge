import { expect, test } from "bun:test";
import { OperationalTelemetry } from "../../src/shared/infrastructure/observability/operational-telemetry";
import { assertStableBrokerDepth, counterDelta, durationDelta } from "../integration/runtime/support";

test("counter deltas reject reset series, decreases and surplus classified observations", () => {
  const owner = new OperationalTelemetry("sqs-consumer", () => {});
  const before = owner.snapshot();
  const retry = { event: "retry", component: "delivery", reason: "redelivery", attempt: 2 } as const;
  owner.observe(retry);
  const once = owner.snapshot();
  expect(counterDelta(before, once, "retries_total", { component: "delivery", reason: "redelivery" })).toBe(1n);
  owner.observe(retry);
  const twice = owner.snapshot();
  expect(() => expect(counterDelta(before, twice, "retries_total")).toBe(1n)).toThrow();
  expect(() => counterDelta(twice, once, "retries_total")).toThrow("decreased");
  expect(() => counterDelta(once, new OperationalTelemetry("sqs-consumer", () => {}).snapshot(), "retries_total"))
    .toThrow("one process series");
});

test("duration oracle checks the exact sum and cumulative count of a boundary, a near-boundary and a tail sample", () => {
  const owner = new OperationalTelemetry("outbox-publisher", () => {});
  const before = owner.snapshot();
  for (const seconds of [0.025, 0.125, 46]) {
    owner.observe({ event: "duration", component: "outbox", outcome: "unknown", seconds });
  }
  const after = owner.snapshot();
  const expected = { count: 3n, sum: 46.15, buckets: [0n, 1n, 1n, 2n, 2n, 2n, 2n, 2n, 2n, 2n] };
  expect(durationDelta(before, after, "outbox", "unknown")).toEqual(expected);
  const [row] = after.histograms;
  const delayed = { ...after, histograms: [{ ...row, sum: 48 }] };
  expect(() => expect(durationDelta(before, delayed, "outbox", "unknown")).toEqual(expected)).toThrow();
  const wrongBuckets = row.buckets.map(bucket => bucket.le === 0.025 ? { ...bucket, count: "0" } : bucket);
  const shifted = { ...after, histograms: [{ ...row, buckets: wrongBuckets }] };
  expect(() => expect(durationDelta(before, shifted, "outbox", "unknown")).toEqual(expected)).toThrow();
});

test("broker depth oracle requires agreement with two observations of a stable broker phase", () => {
  const owner = new OperationalTelemetry("sqs-consumer", () => {});
  owner.shared("broker", { dlq_messages_visible: 2 });
  const positive = owner.snapshot();
  assertStableBrokerDepth(positive, 2, 2);
  expect(() => assertStableBrokerDepth(positive, 1, 1)).toThrow("differs");
  expect(() => assertStableBrokerDepth(positive, 2, 3)).toThrow("changed");
  owner.shared("broker", null);
  expect(() => assertStableBrokerDepth(owner.snapshot(), 0, 0)).toThrow("differs");
  owner.shared("broker", { dlq_messages_visible: 0 });
  assertStableBrokerDepth(owner.snapshot(), 0, 0);
});
