import type { ReferenceWorker } from "./reference-worker";

export type ReferenceSchedule = Readonly<{ pollMs?: number; slots?: number; graceMs?: number }>;
type Timer = (callback: () => void, ms: number) => () => void;

const timer: Timer = (callback, ms) => {
  const handle = setTimeout(callback, ms);
  return () => clearTimeout(handle);
};

function bounded(value: number, max: number, setting: string) {
  if (!Number.isInteger(value) || value < 1 || value > max) throw new RangeError(`Invalid reference worker ${setting}`);
  return value;
}

export class ReferenceScheduler {
  private readonly pollMs: number;
  private readonly slots: number;
  private readonly graceMs: number;
  private readonly inFlight = new Set<Promise<void>>();
  private running = false;
  private cancelPoll?: () => void;
  private drain?: Promise<boolean>;

  constructor(
    private readonly worker: Pick<ReferenceWorker, "runOnce">,
    { pollMs = 1_000, slots = 4, graceMs = 45_000 }: ReferenceSchedule = {},
    private readonly schedule = timer,
  ) {
    this.pollMs = bounded(pollMs, 2_147_483_647, "poll interval");
    this.slots = bounded(slots, 64, "slot count");
    this.graceMs = bounded(graceMs, 2_147_483_647, "drain grace");
  }

  start(): void {
    if (this.running) return;
    if (this.inFlight.size) throw new Error("Reference worker is draining");
    this.drain = undefined;
    this.running = true;
    this.tick();
  }

  stop(): Promise<boolean> {
    if (this.drain) return this.drain;
    this.running = false;
    this.cancelPoll?.();
    this.cancelPoll = undefined;
    if (!this.inFlight.size) return Promise.resolve(true);
    this.drain = new Promise(resolve => {
      const cancelGrace = this.schedule(() => resolve(false), this.graceMs);
      void this.waitForIdle().then(() => { cancelGrace(); resolve(true); });
    });
    return this.drain;
  }

  async waitForIdle(): Promise<void> {
    await Promise.all(this.inFlight);
  }

  private tick(): void {
    if (!this.running) return;
    const available = this.slots - this.inFlight.size;
    for (let slot = 0; slot < available; slot++) {
      const work = Promise.resolve().then(() => this.worker.runOnce(() => this.running))
        .then(() => {}, () => {}).finally(() => { this.inFlight.delete(work); });
      this.inFlight.add(work);
    }
    this.cancelPoll = this.schedule(() => this.tick(), this.pollMs);
  }
}
