import { expect, test } from "bun:test";
import { ReferenceScheduler } from "../../src/messaging/application/reference-scheduler";
import { ReferenceWorker, type ReferenceDiagnostic } from "../../src/messaging/application/reference-worker";

function timers() {
  const pending = new Map<() => void, number>();
  return {
    pending,
    schedule(callback: () => void, ms: number) {
      pending.set(callback, ms);
      return () => { pending.delete(callback); };
    },
    fire(ms: number) {
      const callback = [...pending].find(([, delay]) => delay === ms)?.[0];
      if (!callback) throw new Error("Expected scheduled timer");
      pending.delete(callback);
      callback();
    },
  };
}

test("four reference slots share one 1s poll and stop drains without starting another claim", async () => {
  const clock = timers();
  const work = Promise.withResolvers<"idle">();
  const permitted: (() => boolean)[] = [];
  const scheduler = new ReferenceScheduler({
    runOnce(allowed = () => true) { permitted.push(allowed); return work.promise; },
  }, {}, clock.schedule);
  expect(clock.pending.size).toBe(0);
  scheduler.start();
  scheduler.start();
  await Promise.resolve();
  expect(permitted).toHaveLength(4);
  clock.fire(1_000);
  await Promise.resolve();
  expect(permitted).toHaveLength(4);
  expect([...clock.pending.values()]).toEqual([1_000]);

  const draining = scheduler.stop();
  expect(scheduler.stop()).toBe(draining);
  expect(permitted.every(allowed => !allowed())).toBe(true);
  expect([...clock.pending.values()]).toEqual([45_000]);
  work.resolve("idle");
  expect(await draining).toBe(true);
  expect(clock.pending.size).toBe(0);
});

test("drain deadline leaves in-flight work alone and prevents overlapping restart", async () => {
  const clock = timers();
  const work = Promise.withResolvers<"idle">();
  let calls = 0;
  const scheduler = new ReferenceScheduler({
    runOnce() { calls++; return work.promise; },
  }, { slots: 1, pollMs: 20, graceMs: 100 }, clock.schedule);
  scheduler.start();
  await Promise.resolve();
  const draining = scheduler.stop();
  clock.fire(100);
  expect(await draining).toBe(false);
  expect(() => scheduler.start()).toThrow("draining");
  expect(calls).toBe(1);
  work.resolve("idle");
  await scheduler.waitForIdle();
  scheduler.start();
  await Promise.resolve();
  expect(calls).toBe(2);
  expect(await scheduler.stop()).toBe(true);
  expect(clock.pending.size).toBe(0);
});

test("claim failure emits only a fixed outcome and backlog remains unknown", async () => {
  const diagnostics: ReferenceDiagnostic[] = [];
  const worker = new ReferenceWorker({ run: async () => { throw new Error("sensitive driver details"); } }, message => {
    diagnostics.push(message);
    throw new Error("broken observer");
  });
  expect(await worker.runOnce()).toBe("recoverable");
  expect(diagnostics).toEqual([{ outcome: "recoverable", phase: "claim" }]);
  expect(await worker.backlog()).toEqual({ status: "unknown" });
});
