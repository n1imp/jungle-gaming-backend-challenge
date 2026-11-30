import { randomUUID } from "node:crypto";
import type { OperationalEvent, RuntimeRole, TraceIds } from "../../application/operational-observer";

export const durationBuckets = [0.005, 0.025, 0.1, 0.25, 1, 2.5, 5, 10, 30, 45] as const;
type Labels = Readonly<Record<string, string>>;
type Counter = { name: string; labels: Labels; count: bigint };
type Histogram = { labels: Labels; count: bigint; sum: number; buckets: bigint[] };
type SharedValues = {
  broker: { dlq_messages_visible: number };
  database: {
    outbox_oldest_unpublished_age_seconds: number;
    outbox_exhausted_messages: string;
    reference_jobs_overdue: string;
    reference_jobs_oldest_pending_age_seconds: number;
    referenceBlocked: string;
    outboxDue: string;
  };
};
type ProcessEvent = TraceIds & (
  | { event: "runtime_state"; state: "starting" | "ready" | "unavailable" | "draining" | "stopped" | "grace_expired" |
      "startup_failed"; port?: number }
  | { event: "http_request"; outcome: "success" | "invalid" | "conflict" | "missing" | "rejected" | "unavailable" | "error" }
  | { event: "consumer"; outcome: "ack" | "ack-unknown" | "retry" | "dlq-eligible" | "invalid" |
      "duplicate" | "transport-conflict" | "inbox-anomaly" | "group-mismatch" | "receive-failed" |
      "visibility-failed" | "transaction-unknown"; attempt?: number }
  | { event: "publisher"; outcome: "claimed" | "published" | "retry" | "stale" | "exhausted" | "claim-unknown" |
      "send-unknown" | "mark-unknown" | "poll-failed"; attempt?: number }
  | { event: "reference"; phase: "claim" | "continuation"; outcome: "idle" | "claimed" | "overdue" |
      "uncertain-claim" | "uncertain" | "stale" | "expired" | "observed-terminal" | "recheck" |
      "processed" | "rejected" | "released" | "recoverable" | "blocked" | "retry" | "integrity";
      attempt?: number; boundary?: "commit" | "rollback" | "unconfirmed";
      code?: "40P01" | "40001" | "55P03" | "REFERENCE_STATE_MISMATCH" | "REFERENCE_EVENT_MISMATCH" |
        "REFERENCE_EFFECT_MISMATCH" }
);

export class OperationalTelemetry {
  private readonly processSeries = randomUUID();
  private readonly counters = new Map<string, Counter>();
  private readonly histograms = new Map<string, Histogram>();
  private readonly gauges: { [S in keyof SharedValues]?: SharedValues[S] | null } = {};

  constructor(readonly role: RuntimeRole, private readonly write: (line: string) => void) {}

  log(event: ProcessEvent): void { this.emit(event); }

  readonly observe = (data: OperationalEvent): void => {
    const role = this.role;
    switch (data.event) {
      case "wager_transition":
        this.count("wager_transitions_total", { status: data.status, origin: data.origin });
        break;
      case "duplicate":
        this.count("duplicate_messages_total", { role, classification: data.classification });
        break;
      case "replay":
        this.count("idempotent_replays_total", { role, transport: data.transport });
        break;
      case "identity_conflict":
        this.count("idempotency_conflicts_total", { conflict: data.conflict, transport: data.transport });
        break;
      case "retry":
        this.count("retries_total", { component: data.component, reason: data.reason });
        break;
      case "lock_conflict":
        this.count("lock_conflicts_total", { role, sqlstate_class: data.sqlstate_class });
        break;
      case "duration":
        this.duration({ component: data.component, outcome: data.outcome }, data.seconds);
        return;
      case "reconciliation":
        this.count("reconciliation_mismatches_total", { role, outcome: "mismatch" }, data.outcome === "mismatch" ? 1n : 0n);
        if (data.outcome === "consistent") return;
        break;
      case "lease_rejected":
        this.count("stale_lease_rejections_total", { component: data.component, role });
        break;
      case "commit_unknown":
        this.count("commit_outcomes_unknown_total", { component: data.component, role });
        break;
      case "poison":
        this.count("poison_messages_total", { classification: data.classification, consumer: "wager-transaction-requested-v1" });
        break;
    }
    this.emit(data);
  };

  shared<S extends keyof SharedValues>(source: S, values: SharedValues[S] | null): void {
    this.gauges[source] = values;
  }

  snapshot() {
    const { broker, database } = this.gauges;
    const signals: ("dlq_retention_watch" | "outbox_backlog" | "outbox_exhausted" | "reference_overdue" |
      "reference_blocked")[] = [];
    if (broker?.dlq_messages_visible) signals.push("dlq_retention_watch");
    if (database) {
      if (database.outboxDue !== "0" || database.outbox_exhausted_messages !== "0" ||
          database.outbox_oldest_unpublished_age_seconds > 0) signals.push("outbox_backlog");
      if (database.outbox_exhausted_messages !== "0") signals.push("outbox_exhausted");
      if (database.reference_jobs_overdue !== "0") signals.push("reference_overdue");
      if (database.referenceBlocked !== "0") signals.push("reference_blocked");
    }
    return {
      processSeries: this.processSeries, role: this.role, gauges: { ...this.gauges }, signals,
      counters: [...this.counters.values()].map(({ name, labels, count }) => ({ name, labels, value: count.toString() })),
      histograms: [...this.histograms.values()].map(({ labels, count, sum, buckets }) => ({
        name: "processing_duration_seconds", labels, count: count.toString(), sum,
        buckets: durationBuckets.map((le, index) => ({ le, count: buckets[index].toString() })),
      })),
    };
  }

  flush(): void { this.emit({ event: "metrics_snapshot", ...this.snapshot() }); }

  private count(name: string, labels: Labels, value = 1n): void {
    const key = JSON.stringify([name, labels]);
    const series = this.counters.get(key);
    if (series) series.count += value;
    else this.counters.set(key, { name, labels, count: value });
  }

  private duration(labels: Labels, seconds: number): void {
    if (!Number.isFinite(seconds) || seconds < 0) return;
    const key = JSON.stringify(labels);
    let series = this.histograms.get(key);
    if (!series) {
      series = { labels, count: 0n, sum: 0, buckets: durationBuckets.map(() => 0n) };
      this.histograms.set(key, series);
    }
    series.count++;
    series.sum += seconds;
    for (const [index, limit] of durationBuckets.entries()) {
      if (seconds <= limit) series.buckets[index]++;
    }
  }

  private emit(data: object): void {
    try {
      this.write(JSON.stringify({ ...data, role: this.role, processSeries: this.processSeries }));
    } catch { /* Local logging is advisory. */ }
  }
}
