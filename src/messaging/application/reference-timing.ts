export function referenceDelayMs(attempts: bigint, random = Math.random): number {
  const exponent = attempts < 2n ? 0 : attempts >= 7n ? 6 : Number(attempts - 1n);
  const base = Math.min(60, 2 ** exponent);
  if (base === 60) return 60_000;
  return (base + 1 + Math.floor(random() * Math.min(base, 60 - base))) * 1_000;
}

export function referenceDueAt(now: number, expiresAt: number, delayMs: number): number {
  const next = now + delayMs;
  return now < expiresAt ? Math.min(expiresAt, next) : next;
}
