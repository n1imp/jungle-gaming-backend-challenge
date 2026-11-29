export function retryDelay(count: number, cap: 120 | 300, random = Math.random): number {
  const base = Math.min(cap, 2 * 2 ** Math.min(Math.max(count - 1, 0), cap === 120 ? 6 : 7));
  return base === cap ? cap : base + 1 + Math.floor(random() * Math.min(base, cap - base));
}

export function workerSlots(slots = 4): number {
  if (!Number.isInteger(slots) || slots < 1 || slots > 4) throw new RangeError("Expected one to four messaging slots");
  return slots;
}

export function workerGrace(graceMs = 45_000): number {
  if (!Number.isInteger(graceMs) || graceMs < 1 || graceMs > 45_000) {
    throw new RangeError("Invalid messaging shutdown grace");
  }
  return graceMs;
}

export async function drainWithin(idle: Promise<void>, graceMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      idle.then(() => true),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), graceMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
