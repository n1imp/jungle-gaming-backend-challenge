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
  throw new Error("Timed out waiting for " + description);
}

export class Actor {
  readonly logs: RecordLine[] = [];
  readonly raw: string[] = [];
  readonly pid: number;
  private readonly child;
  private readonly output;
  private readonly errors;
  private signaled = false;

  constructor(readonly role: string, extras: Record<string, string> = {}, fixture = false) {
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

  signal(): void {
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
    assert.equal(status, expected, this.role + " process exit");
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
          try { this.logs.push(JSON.parse(line)); } catch { /* Assert all lines are JSON after shutdown. */ }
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
      async read(url: string) {
        return (await sqs.send(new ReceiveMessageCommand({ QueueUrl: url, MaxNumberOfMessages: 1, WaitTimeSeconds: 0 }),
          request())).Messages?.[0];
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
