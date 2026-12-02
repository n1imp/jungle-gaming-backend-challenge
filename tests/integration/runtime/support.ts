import assert from "node:assert/strict";
import { Client } from "pg";
import {
  DeleteMessageCommand, GetQueueAttributesCommand, GetQueueUrlCommand, ReceiveMessageCommand, SendMessageCommand, SQSClient,
  type Message,
} from "@aws-sdk/client-sqs";
import { createHash } from "node:crypto";

const project = process.env.JUNGLE_RUNTIME_PROJECT ?? "";
const connectionString = process.env.JUNGLE_DB_RUNTIME_URL;

export function assertRuntimeEnvironment(): void {
  assert.match(project, /^jungle-imp-007-[a-f0-9]{16}$/);
  assert.equal(new URL(connectionString ?? "").hostname, "127.0.0.1");
  assert.equal(new URL(connectionString ?? "").pathname, "/jungle_imp_002");
  assert.match(process.env.JUNGLE_SQS_ENDPOINT ?? "", /^http:\/\/127\.0\.0\.1:[0-9]+$/);
}

type RecordLine = Record<string, any>;
type Observation = { index: number; line: RecordLine };
type ProcessSeries = { role: string; processSeries: string };

function latestBefore(observations: readonly Observation[], boundary: number) {
  for (let index = observations.length - 1; index >= 0; index--) {
    const observation = observations[index];
    if (observation.index < boundary) return observation;
  }
}

export class PhaseObservations {
  constructor(private readonly logs: readonly RecordLine[], private readonly series: ProcessSeries) {}

  snapshot(since: number, check: (line: RecordLine) => boolean) {
    return this.observations("metrics_snapshot", since).find(({ line }) => check(line));
  }

  transition(since: number, from: string, to: string) {
    const states = this.observations("runtime_state");
    const previous = latestBefore(states, since);
    const next = states.filter(({ index }) => index >= since);
    if (previous?.line.state === from && next.length === 1 && next[0].line.state === to) return next[0];
  }

  postgresReady(stop: number, restart: number, recovered: number) {
    const states = this.observations("runtime_state");
    const previous = latestBefore(states, stop);
    if (previous?.line.state !== "ready") return;
    const changes = states.filter(({ index }) => index >= stop);
    const ready = changes.at(-1) ?? previous;
    // A continuously ready monitor emits no duplicate state. If it saw the outage,
    // the recovery must follow the unavailable transition and the restart boundary.
    if (changes.length && (changes.length !== 2 || changes[0].line.state !== "unavailable" ||
      ready.line.state !== "ready" || ready.index < restart)) return;
    const snapshot = this.snapshot(Math.max(recovered, ready.index + 1), line =>
      Number.isFinite(line.gauges.broker?.dlq_messages_visible) && line.gauges.broker.dlq_messages_visible >= 0);
    if (snapshot) return { ready, snapshot };
  }

  private observations(event: string, since = 0): Observation[] {
    const matches: Observation[] = [];
    for (let index = since; index < this.logs.length; index++) {
      const line = this.logs[index];
      if (line.event === event && line.role === this.series.role && line.processSeries === this.series.processSeries) {
        matches.push({ index, line });
      }
    }
    return matches;
  }
}

export const actors = new Set<Actor>();
export const allActors: Actor[] = [];

export type RestartDelivery = {
  pid: number; queue: string; messageId: string; bodyHash: string; receiptHash: string; count: number;
};

export type AcceptanceStep = "runtime-acceptance" | "legacy-close" | "restart-entry" | "restart-readiness" |
  "held-receive" | "durable-checks" | "restart-interrupt" | "replacement-readiness" |
  "native-redelivery" | "reconciliation" | "restart-close" | "final-cleanup" |
  "broker-close" | "actor-signal" | "outbox-journal" | "actor-directory-removal" | FocusedWait;

export type FixtureStep = "configuration" | "outbox-observation" | "receive" | "hold-ack" |
  "redelivery-ack" | "before-work" | "commit-barrier" | "runtime";

class DiagnosticError extends Error {}
class WaitTimeout extends Error {}
class CloseFailures extends AggregateError {}

export function diagnosticFailure(step: AcceptanceStep | FixtureStep, reason: unknown): Error {
  if (reason instanceof DiagnosticError || reason instanceof CloseFailures) return reason;
  const code = reason instanceof Error && "code" in reason ? reason.code : undefined;
  const allowedCode = code === "ERR_ASSERTION" || code === "ECONNREFUSED" ||
    code === "ETIMEDOUT" || code === "55P03" || code === "57014" ? code : undefined;
  const kind = reason instanceof WaitTimeout ? "timeout" : reason instanceof assert.AssertionError ? "assertion"
    : reason instanceof Error ? "error" : "rejection";
  const frame = reason instanceof Error && typeof reason.stack === "string"
    ? reason.stack.match(/^\s+at [^\n]*[\/\\]tests[\/\\]integration[\/\\]runtime[\/\\](acceptance|actor|support)\.ts:([0-9]{1,6}):[0-9]{1,6}\)?$/m)
    : null;
  return new DiagnosticError(`${step}: ${kind}${allowedCode ? ` code=${allowedCode}` : ""}${
    frame ? ` frame=tests/integration/runtime/${frame[1]}.ts:${frame[2]}` : ""}`);
}

export async function closeActors(owned: readonly { close(): Promise<void> }[], step: AcceptanceStep) {
  const results = await Promise.allSettled(owned.map(async actor => actor.close()));
  const failures = results.flatMap(result =>
    result.status === "rejected" ? [diagnosticFailure(step, result.reason)] : []);
  if (failures.length) throw new CloseFailures(failures, step + ": actor close failures");
}

export async function finishAcceptance(run: () => Promise<void>, cleanup: () => Promise<Error[]>,
  step: () => AcceptanceStep) {
  let primary: Error | undefined;
  try {
    await run();
  } catch (reason) {
    primary = diagnosticFailure(step(), reason);
  }
  let secondary: Error[];
  try {
    secondary = await cleanup();
  } catch (reason) {
    secondary = [diagnosticFailure("final-cleanup", reason)];
  }
  if (primary && secondary.length) throw new AggregateError([primary, ...secondary], "Runtime acceptance and cleanup failed");
  if (primary) throw primary;
  if (secondary.length) throw new AggregateError(secondary, "Runtime cleanup failed");
}

const fixtureModes = ["consumer", "publisher", "outbox-timing", "val001-before-ack", "val001-redelivery", "val001-before-work"];
const runtimeStates = ["starting", "ready", "unavailable", "draining", "stopped", "grace_expired", "startup_failed"];
const roles = ["api", "sqs-consumer", "reference-worker", "outbox-publisher"];

export function actorDiagnostic(identity: {
  role: string; fixture: string; pid: number; exitCode: number | null; signalCode: string | null;
}, logs: readonly RecordLine[], held: boolean, interrupted: boolean) {
  const role = roles.includes(identity.role) ? identity.role : "unknown";
  let last: RecordLine | undefined;
  for (let i = logs.length - 1; i >= 0 && role !== "unknown"; i--) {
    const line = logs[i];
    if (line && line.event === "runtime_state" && line.role === role && runtimeStates.includes(line.state) &&
        typeof line.processSeries === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(line.processSeries)) {
      last = line;
      break;
    }
  }
  const { pid, exitCode, signalCode } = identity;
  const restart = interrupted ? "interrupt-requested" : held ? "held-without-interrupt" : "hold-not-observed";
  return { role, fixture: identity.fixture === "direct" || fixtureModes.includes(identity.fixture) ? identity.fixture : "unknown",
    pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null, exitCode: Number.isSafeInteger(exitCode) ? exitCode : null,
    signalCode: signalCode === "SIGTERM" || signalCode === "SIGKILL" || signalCode === "SIGINT" ||
      signalCode === "SIGABRT" || signalCode === "SIGSEGV" ? signalCode : signalCode === null ? null : "other",
    restart, state: last?.state ?? null, processSeries: last?.processSeries ?? null };
}

let verifyRestartedBinding: (() => Promise<void>) | undefined;

export async function eventually<T>(description: string, check: () => T | Promise<T>, timeout = 10_000): Promise<NonNullable<T>> {
  const deadline = performance.now() + timeout;
  // Check the binding alongside the first recovery probe under the original deadline.
  let verify = verifyRestartedBinding;
  verifyRestartedBinding = undefined;
  do {
    const result = verify ? (await Promise.all([check(), verify()]))[0] : await check();
    verify = undefined;
    if (result) return result;
    await Bun.sleep(30);
  } while (performance.now() < deadline);
  throw new WaitTimeout("Timed out waiting for " + description);
}

export type FocusedWait = "outbox-backlog-before-sqs-stop" | "publisher-metrics-before-sqs-stop";

export async function diagnoseFocusedWait<T>(step: FocusedWait, wait: () => Promise<T>,
  observe: () => Promise<object>): Promise<T> {
  const started = performance.now();
  console.log("runtime focused wait", step, "begin");
  let result: T;
  try {
    result = await wait();
  } catch (reason) {
    if (reason instanceof WaitTimeout) {
      try {
        console.error("runtime focused timeout", step, JSON.stringify({ elapsedMs: Math.round(performance.now() - started) }));
        console.error("runtime focused observation", step, JSON.stringify(await observe()));
      } catch {
        // The original wait error is the primary failure even if diagnostics fail.
      }
    }
    throw reason;
  }
  console.log("runtime focused wait", step, "pass");
  return result;
}

const publisherOutcomes = ["claimed", "published", "retry", "stale", "exhausted", "claim-unknown",
  "send-unknown", "mark-unknown", "poll-failed"];

export async function focusedOutboxState() {
  const db = new Client({ connectionString, connectionTimeoutMillis: 350, statement_timeout: 350,
    options: "-c default_transaction_read_only=on" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unavailable = { status: "unavailable" };
  const snapshot = async () => {
    await db.connect();
    const { rows: [row] } = await db.query<Record<string, string>>(`
      WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AS at),
      pending AS MATERIALIZED (
        SELECT attempts, total_claims, retry_generation, exhausted_at, lease_until, next_attempt_at, stamp.at
        FROM jungle.outbox_messages CROSS JOIN stamp WHERE published_at IS NULL
      ), counters AS (
        SELECT counter, value, count(*)::text AS n
        FROM pending CROSS JOIN LATERAL (VALUES
          ('attempts', attempts::bigint), ('total_claims', total_claims), ('retry_generation', retry_generation)
        ) AS values_by_counter(counter, value) GROUP BY counter, value
      ), buckets AS (
        SELECT counter, value, n, row_number() OVER (PARTITION BY counter ORDER BY value) AS position FROM counters
      )
      SELECT count(*)::text AS pending,
        count(*) FILTER (WHERE exhausted_at IS NOT NULL)::text AS exhausted,
        count(*) FILTER (WHERE lease_until > at)::text AS leased,
        count(*) FILTER (WHERE lease_until <= at)::text AS expired_leases,
        count(*) FILTER (WHERE exhausted_at IS NULL AND next_attempt_at <= at
          AND (lease_until IS NULL OR lease_until <= at))::text AS due,
        count(*) FILTER (WHERE exhausted_at IS NULL AND next_attempt_at > at)::text AS deferred,
        floor(extract(epoch FROM min(lease_until - at) FILTER (WHERE lease_until > at)) * 1000)::text AS next_lease_expiry_ms,
        floor(extract(epoch FROM min(next_attempt_at - at) FILTER (WHERE exhausted_at IS NULL)) * 1000)::text AS earliest_retry_offset_ms,
        (SELECT coalesce(jsonb_agg(jsonb_build_array(counter, value::text, n) ORDER BY counter, value)
          FILTER (WHERE position <= 16), '[]') FROM buckets)::text AS counter_distribution,
        (SELECT count(*) FILTER (WHERE position > 16)::text FROM buckets) AS omitted_buckets
      FROM pending`);
    return { status: "observed", ...row, counter_distribution: JSON.parse(row.counter_distribution) as unknown };
  };
  try {
    return await Promise.race([snapshot(), new Promise(resolve => {
      timer = setTimeout(resolve, 750, unavailable);
    })]);
  } catch {
    return unavailable;
  } finally {
    clearTimeout(timer);
    // An active pg query makes end() destroy the socket. Cleanup need not wait for the server.
    void db.end().catch(() => {});
  }
}

export class Actor {
  readonly logs: RecordLine[] = [];
  readonly raw: string[] = [];
  readonly pid: number;
  private readonly child;
  private readonly output;
  private readonly errors;
  private signaled = false;
  private interrupted = false;
  private held = false;
  private readonly fixtureMode: string;
  private focusedMetrics?: { count: number; lastIndex: number | null; receivedAt: number | null };

  constructor(readonly role: string, extras: Record<string, string> = {}, fixture = false) {
    this.fixtureMode = fixture ? extras.JUNGLE_RUNTIME_FIXTURE_MODE ?? "unknown" : "direct";
    this.child = Bun.spawn([process.execPath, fixture ? "tests/integration/runtime/actor.ts" : "src/main.ts", role], {
      env: { ...process.env, JUNGLE_HTTP_PORT: "0", JUNGLE_WORKER_SLOTS: "1",
        JUNGLE_OBSERVE_SHARED: role === "sqs-consumer" || role === "outbox-publisher" ? "1" : "0", ...extras },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    this.pid = this.child.pid;
    this.output = this.readOutput();
    this.errors = new Response(this.child.stderr).text();
    actors.add(this);
    allActors.push(this);
  }

  state(state: string, since = 0): Promise<RecordLine> {
    return this.wait("state " + state, line => line.event === "runtime_state" && line.state === state, since);
  }

  phaseObservations(ready: RecordLine): PhaseObservations {
    assert.equal(ready.role, this.role);
    assert.match(ready.processSeries, /^[0-9a-f-]{36}$/);
    return new PhaseObservations(this.logs, { role: this.role, processSeries: ready.processSeries });
  }

  wait(description: string, condition: (line: RecordLine) => boolean, since = 0, timeout?: number) {
    return eventually(this.role + " " + description, () => this.logs.slice(since).find(condition), timeout);
  }

  observeFocusedMetrics(): void {
    this.focusedMetrics = { count: 0, lastIndex: null, receivedAt: null };
  }

  focusedPublisherState(since: number) {
    const { exitCode, signalCode } = this.child;
    const recent = this.logs.slice(-128);
    const metrics = this.focusedMetrics;
    return {
      running: exitCode === null && signalCode === null,
      exitCode: Number.isSafeInteger(exitCode) ? exitCode : null,
      signalled: signalCode !== null,
      state: recent.filter(line => line?.event === "runtime_state" && runtimeStates.includes(line.state)).at(-1)?.state ?? null,
      recentOutcomes: recent.filter(line => line?.event === "publisher" && publisherOutcomes.includes(line.outcome))
        .slice(-12).map(line => line.outcome),
      boundaryIndex: since,
      lastMetricsIndex: metrics?.lastIndex ?? null,
      metricsCount: metrics?.count ?? 0,
      metricsAgeMs: metrics?.receivedAt == null ? null : Math.round(performance.now() - metrics.receivedAt),
    };
  }

  observeHeldDelivery(): void {
    this.held = true;
  }

  protected closeDiagnostic(detail: string, reason: unknown): Error {
    const { exitCode, signalCode } = this.child;
    const status = actorDiagnostic({ role: this.role, fixture: this.fixtureMode, pid: this.pid, exitCode, signalCode },
      this.logs, this.held, this.interrupted);
    const error = diagnosticFailure("runtime", reason);
    return new DiagnosticError(`actor close: ${JSON.stringify(status)} reason=${detail}; ${error.message}`);
  }

  interruptForRestart(marker: RestartDelivery): void {
    assert.equal(marker.pid, this.pid, "barrier belongs to the owned consumer");
    assert.ok(this.role === "sqs-consumer" && this.child.exitCode === null && this.child.signalCode === null);
    this.interrupted = true;
    this.child.kill("SIGKILL");
  }

  signal(): void {
    if (this.interrupted) return;
    if (!this.signaled && this.child.exitCode === null) this.child.kill("SIGTERM");
    this.signaled = true;
  }

  async close(expected = 0): Promise<void> {
    this.signal();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const status = await Promise.race([this.child.exited, new Promise<undefined>(resolve => {
      timeout = setTimeout(resolve, 46_000, undefined);
    })]).finally(() => clearTimeout(timeout));
    if (status === undefined && this.child.exitCode === null) {
      this.child.kill("SIGKILL");
      await this.child.exited;
    }
    actors.delete(this);
    await this.output;
    assert.equal(await this.errors, "", this.role + " stderr");
    if (this.interrupted) {
      assert.notEqual(status, undefined, this.role + " interrupted process must exit");
      assert.equal(this.child.signalCode, "SIGKILL", this.role + " restart signal");
    } else {
      assert.equal(status, expected, this.role + " process exit");
    }
  }

  private async readOutput() {
    const reader = this.child.stdout.pipeThrough(new TextDecoderStream()).getReader();
    let buffered = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffered += value;
        const lines = buffered.split("\n");
        buffered = lines.pop() ?? "";
        for (const line of lines) {
          this.raw.push(line);
          try { this.logs.push(JSON.parse(line)); } catch { /* Assert all lines are JSON after shutdown. */ continue; }
          if (this.focusedMetrics && this.logs.at(-1)?.event === "metrics_snapshot") {
            this.focusedMetrics.count++;
            this.focusedMetrics.lastIndex = this.logs.length - 1;
            this.focusedMetrics.receivedAt = performance.now();
          }
        }
      }
      if (buffered) this.raw.push(buffered);
    } finally {
      reader.releaseLock();
    }
  }
}

export function client() {
  return new Client({ connectionString, connectionTimeoutMillis: 2_000, statement_timeout: 4_000 });
}

export async function query<T extends Record<string, any> = Record<string, any>>(sql: string, values: unknown[] = []): Promise<T[]> {
  const db = client();
  try {
    await db.connect();
    return (await db.query<T>(sql, values)).rows;
  } finally {
    await db.end();
  }
}

export async function command(args: string[]): Promise<string> {
  const child = Bun.spawn(args, { stdin: "ignore", stderr: "pipe", stdout: "pipe" });
  const [stdout, , code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  assert.equal(code, 0, args.slice(0, 2).join(" "));
  return stdout.trim();
}

export async function setDependency(service: "postgres" | "localstack", action: "stop" | "start"): Promise<void> {
  const id = service === "postgres" ? process.env.JUNGLE_RUNTIME_POSTGRES : process.env.JUNGLE_RUNTIME_LOCALSTACK;
  assert.match(id ?? "", /^[0-9a-f]{64}$/);
  const ownership = await command(["docker", "inspect", "--format",
    '{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}}', id!]);
  assert.equal(ownership, project + " " + service);
  await command(action === "stop" ? ["docker", "stop", "--time", "1", id!] : ["docker", "start", id!]);
  if (action === "start") {
    const endpoint = service === "postgres" ? connectionString : process.env.JUNGLE_SQS_ENDPOINT;
    const containerPort = service === "postgres" ? 5432 : 4566;
    const expected = containerPort + "/tcp -> " + new URL(endpoint ?? "").host;
    verifyRestartedBinding = async () => {
      const binding = await command(["docker", "port", id!]);
      assert.equal(binding, expected, service + " binding changed after restart");
      console.log("Owned dependency binding preserved", service, id!.slice(0, 12), binding);
    };
  }
  console.log("Owned dependency action", service, action, id!.slice(0, 12));
}

export async function brokerOracle(endpoint: string) {
  const sqs = new SQSClient({ endpoint, region: "us-east-1", maxAttempts: 1,
    useQueueUrlAsEndpoint: false, credentials: { accessKeyId: "test", secretAccessKey: "test" } });
  const request = () => ({ abortSignal: AbortSignal.timeout(5_000) });
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  const getQueue = async (name: string) => {
    const { QueueUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName: name }), request());
    assert.ok(QueueUrl);
    assert.equal(new URL(QueueUrl).origin, endpoint);
    return QueueUrl;
  };
  try {
    const [source, dlq, events] = await Promise.all([
      getQueue("wager-transactions.fifo"), getQueue("wager-transactions-dlq.fifo"), getQueue("wager-events.fifo"),
    ]);
    return {
      source, dlq, events, close: () => sqs.destroy(),
      async send(body: string, walletId: string, group = "wallet:" + digest(walletId), dedup = digest(body)) {
        return sqs.send(new SendMessageCommand({ QueueUrl: source, MessageBody: body, MessageGroupId: group,
          MessageDeduplicationId: dedup }), request());
      },
      async attrs(url: string) {
        const { Attributes } = await sqs.send(new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: ["All"] }), request());
        return Attributes ?? {};
      },
      async read(url: string, wait = 0) {
        return (await sqs.send(new ReceiveMessageCommand({ QueueUrl: url, MaxNumberOfMessages: 1, WaitTimeSeconds: wait }),
          { abortSignal: AbortSignal.timeout((wait + 5) * 1_000) })).Messages?.[0];
      },
      async remove(url: string, message: Message) {
        assert.ok(message.ReceiptHandle);
        await sqs.send(new DeleteMessageCommand({ QueueUrl: url, ReceiptHandle: message.ReceiptHandle }), request());
      },
    };
  } catch (error) {
    sqs.destroy();
    throw error;
  }
}

export function counter(snapshot: RecordLine, name: string, labels: Record<string, string> = {}): bigint {
  return snapshot.counters.filter((row: RecordLine) => row.name === name &&
    Object.entries(labels).every(([key, value]) => row.labels[key] === value))
    .reduce((sum: bigint, row: RecordLine) => sum + BigInt(row.value), 0n);
}

export function counterDelta(before: RecordLine, after: RecordLine, name: string, labels: Record<string, string> = {}): bigint {
  assertSameSeries(before, after);
  const delta = counter(after, name, labels) - counter(before, name, labels);
  assert.ok(delta >= 0n, `${name} decreased in one process series`);
  return delta;
}

export function assertSameSeries(before: RecordLine, after: RecordLine): void {
  assert.equal(after.role, before.role);
  assert.match(before.processSeries, /^[0-9a-f-]{36}$/);
  assert.equal(after.processSeries, before.processSeries, "snapshots must belong to one process series");
}

const durationLimits = [0.005, 0.025, 0.1, 0.25, 1, 2.5, 5, 10, 30, 45];

export function durationDelta(before: RecordLine, after: RecordLine, component: string, outcome: string) {
  assertSameSeries(before, after);
  const read = (snapshot: RecordLine) => {
    const matches = snapshot.histograms.filter((row: RecordLine) =>
      row.labels.component === component && row.labels.outcome === outcome);
    assert.ok(matches.length <= 1, "duplicate histogram series");
    const [row] = matches;
    if (!row) return { count: 0n, sum: 0, buckets: durationLimits.map(() => 0n) };
    assert.equal(row.name, "processing_duration_seconds");
    assert.deepEqual(row.labels, { component, outcome });
    assert.deepEqual(row.buckets.map((bucket: RecordLine) => bucket.le), durationLimits);
    assert.ok(Number.isFinite(row.sum) && row.sum >= 0);
    return { count: BigInt(row.count), sum: Number(row.sum), buckets: row.buckets.map((bucket: RecordLine) => BigInt(bucket.count)) };
  };
  const start = read(before);
  const end = read(after);
  const count = end.count - start.count;
  const sum = end.sum - start.sum;
  assert.ok(count >= 0n && sum >= 0);
  let previous = 0n;
  const buckets = end.buckets.map((value: bigint, index: number) => {
    const delta = value - start.buckets[index];
    assert.ok(delta >= previous && delta <= count);
    previous = delta;
    return delta;
  });
  if (count === 1n) assert.deepEqual(buckets, durationLimits.map(limit => sum <= limit ? 1n : 0n));
  return { count, sum, buckets };
}

type OutboxOutcome = "confirmed" | "unknown";
type ClaimIdentity = { id: string; attempt: number };
type OutboxAttempt = ClaimIdentity & { outcome: OutboxOutcome };
export type OutboxTiming = OutboxAttempt & {
  role: string; processSeries: string; component: string; seconds: number;
  start: readonly [number, number]; end: readonly [number, number];
};

const attemptKey = ({ id, attempt }: ClaimIdentity) => JSON.stringify([id, attempt]);

export function assertOutboxDurations(before: RecordLine, after: RecordLine, expected: readonly OutboxAttempt[],
  observations: readonly OutboxTiming[]) {
  assertSameSeries(before, after);
  assert.equal(before.role, "outbox-publisher");
  const remaining = new Map(expected.map(attempt => [attemptKey(attempt), attempt.outcome]));
  assert.equal(remaining.size, expected.length, "duplicate source claim");
  const samples = observations.map(sample => {
    assert.equal(sample.component, "outbox", "wrong duration component");
    assertSameSeries(before, sample);
    const key = attemptKey(sample);
    assert.ok(remaining.has(key), "extra or duplicate duration sample");
    assert.equal(sample.outcome, remaining.get(key), "wrong duration outcome");
    remaining.delete(key);
    const [startLower, startUpper] = sample.start;
    const [endLower, endUpper] = sample.end;
    assert.ok([startLower, startUpper, endLower, endUpper].every(Number.isFinite) &&
      0 <= startLower && startLower <= startUpper && startUpper <= endLower && endLower <= endUpper,
    "invalid source boundaries");
    const lower = (endLower - startUpper) / 1_000;
    const upper = (endUpper - startLower) / 1_000;
    assert.ok(sample.seconds >= lower && sample.seconds <= upper, "duration outside source boundaries");
    const buckets = durationLimits.map(limit => {
      assert.equal(lower <= limit, upper <= limit, `source interval straddles ${limit}s`);
      return upper <= limit ? 1n : 0n;
    });
    return { ...sample, lower, upper, buckets };
  });
  assert.equal(remaining.size, 0, "missing duration sample");
  return (["unknown", "confirmed"] as const).map(outcome => {
    const series = samples.filter(sample => sample.outcome === outcome);
    const actual = durationDelta(before, after, "outbox", outcome);
    const count = BigInt(series.length);
    const buckets = durationLimits.map((_, index) => series.reduce((total, sample) => total + sample.buckets[index], 0n));
    assert.equal(actual.count, count, "duration count differs from source claims");
    const sumAt = (snapshot: RecordLine) => Number(snapshot.histograms.find((row: RecordLine) =>
      row.labels.component === "outbox" && row.labels.outcome === outcome)?.sum ?? 0);
    const baseline = sumAt(before);
    // Use the same evaluation order as the cumulative series. Subtract the
    // baseline once so a large pre-phase sum cannot introduce a false mismatch.
    const fold = (value: "seconds" | "lower" | "upper") => series.reduce((total, sample) => total + sample[value], baseline);
    const recomposed = fold("seconds");
    const sum = recomposed - baseline;
    const lower = fold("lower") - baseline;
    const upper = fold("upper") - baseline;
    assert.ok(actual.sum >= lower && actual.sum <= upper, "aggregate sum outside source bounds");
    assert.equal(sumAt(after), recomposed, "aggregate sum differs from source-validated samples");
    assert.deepEqual(actual.buckets, buckets, "duration buckets differ from source intervals");
    return { outcome, expected: { count, sum, lower, upper, buckets }, actual, samples: series };
  });
}

type WriteResult = { kind: "sweep" | "marked" | "other" } |
  { kind: "claim"; claims: ClaimIdentity[] };
export type OutboxTraceEntry = { at: number } & (
  { kind: "write_start" } |
  { kind: "write_end"; started: number; result: WriteResult } |
  { kind: "send"; dedupId: string; acknowledged: boolean } |
  { kind: "disposition"; id: string; attempt: number; outcome: "published" | "send-unknown" } |
  { kind: "duration"; component: string; outcome: string; seconds: number }
);

export function focusedOutboxTrace(trace: readonly OutboxTraceEntry[]) {
  const tail = trace.slice(-24);
  return tail.flatMap((entry): object[] => {
    if (!entry || !Number.isFinite(entry.at)) return [];
    const offsetMs = Math.round(entry.at - tail[0].at);
    if (entry.kind === "write_start") return [{ kind: "write_start", offsetMs }];
    if (entry.kind === "write_end") {
      const result = entry.result?.kind;
      if (result === "claim" && Array.isArray(entry.result.claims)) {
        return [{ kind: "write_end", offsetMs, result, claims: entry.result.claims.length }];
      }
      if (result === "marked" || result === "sweep" || result === "other") return [{ kind: "write_end", offsetMs, result }];
    }
    if (entry.kind === "send" && typeof entry.acknowledged === "boolean") {
      return [{ kind: "send", offsetMs, acknowledged: entry.acknowledged }];
    }
    if (entry.kind === "disposition" && (entry.outcome === "published" || entry.outcome === "send-unknown") &&
        Number.isSafeInteger(entry.attempt)) {
      return [{ kind: "disposition", offsetMs, outcome: entry.outcome, attempt: entry.attempt }];
    }
    if (entry.kind === "duration" && (entry.outcome === "confirmed" || entry.outcome === "unknown") && Number.isFinite(entry.seconds)) {
      return [{ kind: "duration", offsetMs, outcome: entry.outcome, durationMs: Math.round(entry.seconds * 1000) }];
    }
    return [];
  });
}

export function outboxTimings(trace: readonly OutboxTraceEntry[], series: { role: string; processSeries: string },
  from: number, to: number) {
  assert.ok(Number.isSafeInteger(from) && Number.isSafeInteger(to) && 0 <= from && from <= to && to <= trace.length);
  const phase = trace.slice(from, to);
  const claims = phase.flatMap((entry, offset) => entry.kind === "write_end" && entry.result.kind === "claim" &&
    entry.result.claims.length ? [{ ...entry, index: from + offset, claims: entry.result.claims }] : []);
  const observations = claims.map(({ index, started, claims: claimedEvents }, claimIndex): OutboxTiming => {
    assert.equal(claimedEvents.length, 1, "one publisher slot must claim one event at a time");
    const [claim] = claimedEvents;
    const start = trace[started];
    const sweep = trace[started - 1];
    assert.ok(started > from && start?.kind === "write_start" && sweep?.kind === "write_end" && sweep.result.kind === "sweep",
      "claim must follow its completed sweep in this phase");
    assert.ok(started < index);
    const path = trace.slice(index + 1, claims[claimIndex + 1]?.started ?? to);
    const sends = path.filter(entry => entry.kind === "send");
    const dispositions = path.filter(entry => entry.kind === "disposition");
    const durations = path.filter(entry => entry.kind === "duration");
    assert.equal(sends.length, 1, "exactly one broker result per claim");
    assert.equal(dispositions.length, 1, "exactly one publisher disposition per claim");
    assert.equal(durations.length, 1, "exactly one raw duration per claim");
    const [send] = sends;
    const [disposition] = dispositions;
    const [duration] = durations;
    assert.equal(send.dedupId, createHash("sha256").update(claim.id).digest("hex"), "broker deduplication identity");
    assert.equal(disposition.id, claim.id);
    assert.equal(disposition.attempt, claim.attempt);
    const outcome = send.acknowledged ? "confirmed" : "unknown";
    assert.equal(disposition.outcome, send.acknowledged ? "published" : "send-unknown");
    assert.equal(duration.outcome, outcome);
    assert.ok(send.at <= disposition.at && disposition.at <= duration.at, "invalid disposition order");
    let end: OutboxTiming["end"] = [send.at, disposition.at];
    if (outcome === "confirmed") {
      const writes = path.filter(entry => entry.kind === "write_end")
        .filter(entry => entry.at >= send.at && entry.at <= disposition.at);
      assert.equal(writes.length, 1, "expected one durable mark after acknowledged send");
      const [mark] = writes;
      assert.equal(mark.result.kind, "marked");
      end = [mark.at, duration.at];
    }
    return { ...series, ...claim, outcome, component: duration.component, seconds: duration.seconds,
      start: [sweep.at, start.at], end };
  });
  for (const kind of ["send", "disposition", "duration"]) {
    assert.equal(phase.filter(entry => entry.kind === kind).length, claims.length, `unpaired ${kind} evidence`);
  }
  return observations;
}

export function assertStableBrokerDepth(snapshot: RecordLine, before: number, after: number): void {
  assert.ok(Number.isSafeInteger(before) && before >= 0);
  assert.equal(after, before, "broker depth changed across the gauge snapshot");
  assert.equal(snapshot.gauges.broker?.dlq_messages_visible, before, "broker gauge differs from independent observations");
}

export const latestMetrics = (actor: Actor) => actor.logs.filter(line => line.event === "metrics_snapshot").at(-1)!;

export function findLockRetrySnapshot(logs: readonly RecordLine[], observedResponseAt: number, correlationId: string) {
  // The actor's stdout can still contain pre-response snapshots when the client receives HTTP 200.
  const completion = logs.findIndex(line =>
    line.event === "http_request" && line.outcome === "success" && line.correlationId === correlationId);
  if (completion < 0) return undefined;
  return logs.slice(Math.max(observedResponseAt, completion + 1)).find(line =>
    line.event === "metrics_snapshot" && counter(line, "lock_conflicts_total") === 1n &&
    counter(line, "retries_total", { component: "sql", reason: "55P03" }) === 1n);
}
