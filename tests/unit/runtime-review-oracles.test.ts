import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { OperationalTelemetry } from "../../src/shared/infrastructure/observability/operational-telemetry";
import {
  assertOutboxDurations, assertStableBrokerDepth, counterDelta, durationDelta, outboxTimings,
  type OutboxTiming, type OutboxTraceEntry,
} from "../integration/runtime/support";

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

test("the multi-claim oracle rejects a bad sum, buckets, identity or timing even with the correct count", () => {
  const telemetry = new OperationalTelemetry("outbox-publisher", () => {});
  telemetry.observe({ event: "duration", component: "outbox", outcome: "unknown", seconds: 64 });
  const before = telemetry.snapshot();
  const series = { role: before.role, processSeries: before.processSeries };
  const expected = [
    { id: "first", attempt: 1, outcome: "unknown" },
    { id: "second", attempt: 1, outcome: "unknown" },
  ] as const;
  const samples: OutboxTiming[] = [
    { ...series, ...expected[0], component: "outbox", start: [100, 100], end: [125, 125], seconds: 0.025 },
    { ...series, ...expected[1], component: "outbox", start: [200, 200.25], end: [326, 326.25], seconds: 0.126 },
  ];
  for (const { seconds } of samples) telemetry.observe({ event: "duration", component: "outbox", outcome: "unknown", seconds });
  const after = telemetry.snapshot();
  const [row] = after.histograms;
  const check = (observations = samples, histogram = row) =>
    assertOutboxDurations(before, { ...after, histograms: [histogram] }, expected, observations);
  expect(check()[0].actual).toEqual({ count: 2n, sum: 64 + 0.025 + 0.126 - 64,
    buckets: [0n, 1n, 1n, 2n, 2n, 2n, 2n, 2n, 2n, 2n] });
  expect(() => check(samples, { ...row, sum: row.sum + 0.0001 })).toThrow("differs from source-validated samples");
  const buckets = row.buckets.map(bucket => bucket.le === 0.025 ? { ...bucket, count: "0" } : bucket);
  expect(() => check(samples, { ...row, buckets })).toThrow("buckets differ");
  expect(() => check([samples[0], samples[0]])).toThrow("duplicate duration");
  expect(() => check([samples[0]])).toThrow("missing duration");
  expect(() => check([{ ...samples[0], processSeries: "different" }, samples[1]])).toThrow("one process series");
  expect(() => check([{ ...samples[0], outcome: "confirmed" }, samples[1]])).toThrow("wrong duration outcome");
  expect(() => check([{ ...samples[0], end: [126, 126] }, samples[1]])).toThrow("outside source boundaries");
  expect(() => check([{ ...samples[0], end: [124, 126] }, samples[1]])).toThrow("straddles");
});

test("the live pairing uses the sweep, claim and broker failure instead of recovery or prior-phase timestamps", () => {
  const series = { role: "outbox-publisher", processSeries: "series" };
  const trace: OutboxTraceEntry[] = [
    { kind: "write_start", at: 1 },
    { kind: "write_end", at: 2, started: 0, result: { kind: "sweep" } },
    { kind: "write_start", at: 2.1 },
    { kind: "write_end", at: 26, started: 2, result: { kind: "claim", claims: [{ id: "event", attempt: 1 }] } },
    { kind: "send", at: 40, dedupId: createHash("sha256").update("event").digest("hex"), acknowledged: false },
    { kind: "disposition", at: 40.1, id: "event", attempt: 1, outcome: "send-unknown" },
    { kind: "write_start", at: 45 },
    { kind: "write_end", at: 60, started: 6, result: { kind: "marked" } },
    { kind: "duration", at: 61, component: "outbox", outcome: "unknown", seconds: 0.038 },
  ];
  expect(outboxTimings(trace, series, 0, trace.length)).toEqual([{
    ...series, id: "event", attempt: 1, outcome: "unknown", component: "outbox", seconds: 0.038,
    start: [2, 2.1], end: [40, 40.1],
  }]);
  expect(() => outboxTimings(trace, series, 2, trace.length)).toThrow("completed sweep in this phase");
  expect(() => outboxTimings(trace, series, 0, trace.length - 1)).toThrow("exactly one raw duration");
});
