import { expect, test } from "bun:test";
import { PhaseObservations } from "../integration/runtime/support";

const stream = (role: string, processSeries = "series") => ({ role, processSeries });
const consumer = stream("sqs-consumer");
const publisher = stream("outbox-publisher");
const state = (value: string, actor = consumer) => ({ ...actor, event: "runtime_state", state: value });
const availableDatabase = { reference_jobs_overdue: "0" };
const availableBroker = { dlq_messages_visible: 0 };
const databaseGauge = (value: typeof availableDatabase | null, actor = publisher) => ({
  ...actor, event: "metrics_snapshot", gauges: { database: value },
});
const brokerGauge = (value: typeof availableBroker | null, actor = consumer) => ({
  ...actor, event: "metrics_snapshot", gauges: { broker: value },
});

function hasDatabase({ gauges }: Record<string, unknown>) {
  return typeof gauges === "object" && gauges !== null && "database" in gauges && !!gauges.database;
}

function hasBroker({ gauges }: Record<string, unknown>) {
  if (typeof gauges !== "object" || gauges === null || !("broker" in gauges)) return false;
  const { broker } = gauges;
  return typeof broker === "object" && broker !== null &&
    "dlq_messages_visible" in broker && broker.dlq_messages_visible === 0;
}

test("rejects the two historical recovery matches and observes fresh gauges, including zero DLQ depth", () => {
  const db = [databaseGauge(availableDatabase), databaseGauge(null)];
  const sqs = [brokerGauge(availableBroker), brokerGauge(null)];
  const pg = new PhaseObservations(db, publisher);
  const broker = new PhaseObservations(sqs, consumer);
  expect(db.find(hasDatabase)).toBe(db[0]);
  expect(sqs.find(hasBroker)).toBe(sqs[0]);
  expect(pg.snapshot(1, hasDatabase)).toBeUndefined();
  expect(broker.snapshot(1, hasBroker)).toBeUndefined();
  expect(pg.snapshot(1, row => row.gauges.database === null)?.index).toBe(1);
  expect(broker.snapshot(1, row => row.gauges.broker === null)?.index).toBe(1);
  db.push(databaseGauge(availableDatabase, consumer), databaseGauge(availableDatabase));
  sqs.push(brokerGauge(availableBroker, stream(consumer.role, "replaced")), brokerGauge(availableBroker));
  expect(pg.snapshot(2, hasDatabase)?.index).toBe(3);
  expect(broker.snapshot(2, hasBroker)?.index).toBe(3);
});

test("accepts an unchanged ready state only with a fresh same-series observation after PostgreSQL recovers", () => {
  const logs = [state("ready"), brokerGauge(availableBroker)];
  const actor = new PhaseObservations(logs, consumer);
  expect(actor.postgresReady(2, 2, 2)).toBeUndefined();
  logs.push(brokerGauge(availableBroker, stream(consumer.role, "replaced")));
  expect(actor.postgresReady(2, 2, 2)).toBeUndefined();
  logs.push(brokerGauge(availableBroker));
  expect(actor.postgresReady(2, 2, 2)?.snapshot.index).toBe(3);
});

test("requires ordered PostgreSQL recovery if the consumer observed an outage", () => {
  const logs = [state("ready"), state("unavailable"), brokerGauge(availableBroker)];
  const actor = new PhaseObservations(logs, consumer);
  expect(actor.postgresReady(1, 2, 2)).toBeUndefined();
  logs.push(state("ready", publisher));
  expect(actor.postgresReady(1, 2, 2)).toBeUndefined();
  logs.push(state("ready"));
  expect(actor.postgresReady(1, 2, 2)).toBeUndefined();
  logs.push(brokerGauge(availableBroker));
  expect(actor.postgresReady(1, 2, 2)?.ready.index).toBe(4);
  expect(actor.postgresReady(1, 5, 5)).toBeUndefined();
});

test("requires a new ordered same-series SQS transition at each boundary", () => {
  const logs = [state("ready"), state("unavailable"), state("ready")];
  const actor = new PhaseObservations(logs, consumer);
  expect(actor.transition(3, "ready", "unavailable")).toBeUndefined();
  logs.push(state("unavailable", publisher), state("unavailable", stream(consumer.role, "replaced")));
  expect(actor.transition(3, "ready", "unavailable")).toBeUndefined();
  logs.push(state("unavailable"));
  expect(actor.transition(3, "ready", "unavailable")?.index).toBe(5);
  expect(actor.transition(6, "unavailable", "ready")).toBeUndefined();
  logs.push(state("ready"));
  expect(actor.transition(6, "unavailable", "ready")?.index).toBe(6);
  logs.push(state("unavailable"));
  expect(actor.transition(6, "unavailable", "ready")).toBeUndefined();
  expect(actor.transition(3, "ready", "unavailable")).toBeUndefined();
});
