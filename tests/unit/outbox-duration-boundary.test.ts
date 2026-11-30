import { expect, spyOn, test } from "bun:test";
import { FinancialTransactionError } from "../../src/financial/application/operation-recovery";
import { OutboxPublisher } from "../../src/messaging/application/outbox-publisher";
import type { OutboxClaim, OutboxDeliveryRepository } from "../../src/messaging/application/outbox-persistence";
import { OperationalTelemetry } from "../../src/shared/infrastructure/observability/operational-telemetry";

const claim: OutboxClaim = { id: "event-1", token: "claim-1", generation: 0n, attempts: 1 };
const message = { destination: "events.fifo", body: "{}", groupId: "wallet-1", dedupId: claim.id };
const bounds = [0.005, 0.025, 0.1, 0.25, 1, 2.5, 5, 10, 30, 45] as const;

test.each([
  ["published", ["send", "mark", "status"], ["claimed", "mark-unknown", "published"]],
  ["stale", ["send", "mark", "status"], ["claimed", "mark-unknown", "stale"]],
  ["owned", ["send", "mark", "status", "mark"], ["claimed", "mark-unknown", "published"]],
  ["failed", ["send", "mark", "status"], ["claimed", "mark-unknown", "mark-unknown"]],
  ["send", ["send", "status", "reschedule"], ["claimed", "send-unknown", "retry"]],
  ["confirmed", ["send", "mark"], ["claimed", "published"]],
] as const)("observes one claim duration and drains through the %s outcome", async (scenario, expectedEffects, expectedReports) => {
  let now = 1_000;
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  const enteredRecovery = Promise.withResolvers<void>();
  const releaseRecovery = Promise.withResolvers<void>();
  const observed = Promise.withResolvers<void>();
  const effects: string[] = [];
  const reports: string[] = [];
  const telemetry = new OperationalTelemetry("outbox-publisher", () => {});
  let marks = 0;
  const deliveries: OutboxDeliveryRepository = {
    sweepExhausted: async () => 0,
    claim: async () => { now = 1_020; return [claim]; },
    verify: async () => message,
    markPublished: async () => {
      effects.push("mark");
      if (++marks === 1) {
        now = 1_125;
        if (scenario !== "confirmed") throw new FinancialTransactionError("commit-unknown", undefined);
      }
      return true;
    },
    publicationStatus: async () => {
      effects.push("status");
      enteredRecovery.resolve();
      await releaseRecovery.promise;
      if (scenario === "failed") throw new Error("Controlled recovery failure");
      return scenario === "stale" || scenario === "published" ? scenario : "owned";
    },
    reschedule: async (_claim, _delay, stopping) => {
      effects.push("reschedule");
      return stopping?.aborted ? undefined : true;
    },
    rearm: async () => { throw new Error("Unexpected rearm"); },
    backlog: async () => { throw new Error("Unexpected backlog query"); },
  };
  const publisher = new OutboxPublisher({ run: work => work({ deliveries }) }, {
    send: async () => {
      effects.push("send");
      if (scenario === "send") {
        now = 1_125;
        throw new Error("Controlled send uncertainty");
      }
    },
  }, {
    slots: 1,
    diagnostics: event => {
      reports.push(event.outcome);
      if (event.outcome === "mark-unknown" || event.outcome === "send-unknown") {
        now = 1_800;
        throw new Error("Controlled diagnostic failure");
      }
    },
    observer: event => {
      telemetry.observe(event);
      if (event.event === "duration") {
        observed.resolve();
        throw new Error("Controlled observer failure");
      }
    },
  });

  try {
    publisher.start();
    let draining: Promise<boolean> | undefined;
    if (scenario !== "confirmed") {
      await enteredRecovery.promise;
      expect(telemetry.snapshot().histograms).toEqual([]);
      // The send path must be allowed to finish its existing reschedule while running.
      if (scenario !== "send") {
        draining = publisher.stop();
        expect(await Promise.race([draining, Promise.resolve("pending")])).toBe("pending");
      }
      now = 3_000;
      releaseRecovery.resolve();
    }
    await observed.promise;
    expect(await (draining ?? publisher.stop())).toBe(true);
    expect(effects).toEqual([...expectedEffects]);
    expect(reports).toEqual([...expectedReports]);
    expect(telemetry.snapshot().histograms).toEqual([{
      name: "processing_duration_seconds", labels: { component: "outbox", outcome: scenario === "confirmed" ? "confirmed" : "unknown" },
      count: "1", sum: 0.125, buckets: bounds.map((le, index) => ({ le, count: index < 3 ? "0" : "1" })),
    }]);
  } finally {
    releaseRecovery.resolve();
    await publisher.stop();
    clock.mockRestore();
  }
});

test("publisher aggregates heterogeneous claims at the mark or first uncertainty boundary", async () => {
  const telemetry = new OperationalTelemetry("outbox-publisher", () => {});
  let now = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  const cases = [
    { start: 1_000, end: 1_005, boundary: "mark" },
    { start: 2_000, end: 2_025, boundary: "unknown-mark" },
    { start: 3_000, end: 3_024, boundary: "mark" },
    { start: 4_000, end: 4_026, boundary: "unknown-send" },
    { start: 5_000, end: 5_101, boundary: "mark" },
    { start: 6_000, end: 52_000, boundary: "unknown-mark" },
  ] as const;

  try {
    for (const stimulus of cases) {
      const recovered = Promise.withResolvers<void>();
      const enteredRecovery = Promise.withResolvers<void>();
      const observed = Promise.withResolvers<void>();
      const before = telemetry.snapshot();
      const deliveries: OutboxDeliveryRepository = {
        sweepExhausted: async () => { now = stimulus.start; return 0; },
        claim: async () => [claim],
        verify: async () => message,
        markPublished: async () => {
          now = stimulus.end;
          if (stimulus.boundary === "unknown-mark") throw new FinancialTransactionError("commit-unknown", undefined);
          return true;
        },
        publicationStatus: async () => {
          enteredRecovery.resolve();
          await recovered.promise;
          return stimulus.boundary === "unknown-send" ? "owned" : "published";
        },
        reschedule: async () => true,
        rearm: async () => { throw new Error("Unexpected rearm"); },
        backlog: async () => { throw new Error("Unexpected backlog query"); },
      };
      const publisher = new OutboxPublisher({ run: work => work({ deliveries }) }, {
        send: async () => {
          if (stimulus.boundary === "unknown-send") {
            now = stimulus.end;
            throw new Error("Controlled send uncertainty");
          }
        },
      }, {
        slots: 1,
        observer: event => {
          telemetry.observe(event);
          if (event.event === "duration") observed.resolve();
        },
      });
      try {
        publisher.start();
        if (stimulus.boundary !== "mark") {
          await enteredRecovery.promise;
          expect(telemetry.snapshot().histograms).toEqual(before.histograms);
          now = stimulus.end + 1_500;
          recovered.resolve();
        }
        await observed.promise;
      } finally {
        recovered.resolve();
        expect(await publisher.stop()).toBe(true);
      }
    }
  } finally {
    clock.mockRestore();
  }

  expect(telemetry.snapshot().histograms).toEqual([
    { name: "processing_duration_seconds", labels: { component: "outbox", outcome: "confirmed" }, count: "3",
      sum: 0.005 + 0.024 + 0.101,
      buckets: bounds.map((le, index) => ({ le, count: ["1", "2", "2", "3", "3", "3", "3", "3", "3", "3"][index] })) },
    { name: "processing_duration_seconds", labels: { component: "outbox", outcome: "unknown" }, count: "3",
      sum: 0.025 + 0.026 + 46,
      buckets: bounds.map((le, index) => ({ le, count: ["0", "1", "2", "2", "2", "2", "2", "2", "2", "2"][index] })) },
  ]);
});
