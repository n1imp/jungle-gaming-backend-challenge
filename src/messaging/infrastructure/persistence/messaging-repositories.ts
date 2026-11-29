import { messageDigest, walletMessageGroup } from "../../application/wager-delivery";
import { IncompleteInbox, type InboxIdentity, type InboxOutcome } from "../../application/inbox-persistence";
import type { Knex } from "knex";
import type { OutboxWriter } from "../../../financial/application/persistence";
import { databaseClock, instantFromDatabase, instantToDatabase } from "../../../shared/infrastructure/persistence/postgres-values";
import {
  inboxFromRecord, outboxFromRecord, pendingReferenceFromRecord,
  type InboxRecord, type OutboxRecord, type PendingReferenceRecord,
} from "./messaging-records";

export function inboxRepository(sql: Knex.Transaction) {
  const reserved: [string, string][] = [];
  const inbox = () => sql<InboxRecord>("jungle.inbox_messages");
  const byIdentity = ({ consumerName, messageId }: InboxIdentity) =>
    inbox().where({ consumer_name: consumerName, message_id: messageId });
  return {
    async assertComplete() {
      if (reserved.length && await inbox().whereIn(["consumer_name", "message_id"], reserved)
        .whereNull("disposition").first("message_id")) {
        throw new Error("Cannot commit an incomplete inbox reservation");
      }
    },
    async reserve(identity: InboxIdentity, payloadHash: string) {
      const inserted = await inbox().insert({
        consumer_name: identity.consumerName, message_id: identity.messageId, payload_hash: payloadHash,
      }).onConflict(["consumer_name", "message_id"]).ignore().returning("message_id");
      if (inserted.length === 1) {
        reserved.push([identity.consumerName, identity.messageId]);
        return { inserted: true } as const;
      }

      const row = await byIdentity(identity).first();
      if (!row?.disposition) throw new IncompleteInbox("Conflicting inbox is absent or incomplete");
      return { inserted: false, existing: inboxFromRecord(row) } as const;
    },
    async complete(identity: InboxIdentity, outcome: InboxOutcome, transactionId: string | null) {
      if (!reserved.some(([consumer, message]) => consumer === identity.consumerName && message === identity.messageId)) {
        throw new Error("Inbox completion requires a reservation in this transaction");
      }
      const updated = await byIdentity(identity).whereNull("disposition").update({
        disposition: outcome.disposition, outcome_code: outcome.outcomeCode, transaction_id: transactionId,
        processed_at: sql.raw("date_trunc('milliseconds', clock_timestamp())"),
      });
      if (updated !== 1) throw new Error("Inbox completion matched no incomplete row");
    },
    async find(identity: InboxIdentity) {
      const row = await byIdentity(identity).first();
      return row && inboxFromRecord(row);
    },
  };
}

export function outboxRepository(sql: Knex.Transaction) {
  const outbox = () => sql<OutboxRecord>("jungle.outbox_messages");
  const enqueue: OutboxWriter["enqueue"] = async (event, walletId) => {
    const occurredAt = instantToDatabase(Date.parse(event.occurredAt));
    if (!/^[0-9]{4}-/.test(event.occurredAt) || occurredAt.toISOString() !== event.occurredAt) {
      throw new RangeError("Expected canonical v1 event instant in UTC milliseconds");
    }
    await outbox().insert({
      id: event.eventId, aggregate_id: event.aggregateId, event_type: event.eventType, payload: event, occurred_at: occurredAt,
      destination: "wager-events.fifo", message_group_id: walletMessageGroup(walletId), dedup_id: messageDigest(event.eventId),
    });
  };
  return {
    enqueue,
    async referenceEvents(transactionId: string) {
      return outbox().where(part => part
        .where({ event_type: "WagerTransactionPendingReference", aggregate_id: transactionId })
        .orWhereRaw("payload #>> '{data,transactionId}' = ?", [transactionId]))
        .select("id", "event_type", "aggregate_id", "payload", "occurred_at")
        .then(rows => rows.map(row => ({
          id: row.id, type: row.event_type, aggregateId: row.aggregate_id,
          payload: row.payload, occurredAt: instantFromDatabase(row.occurred_at),
        })));
    },
    async find(id: string) {
      const row = await outbox().where({ id }).first();
      return row && outboxFromRecord(row);
    },
  };
}

export function pendingReferenceRepository(sql: Knex.Transaction) {
  return {
    async create(transactionId: string, ttlMs = 900_000) {
      if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new RangeError("Invalid pending reference TTL");
      const { rows: [row] } = await sql.raw<{ rows: { pending_since: unknown }[] }>(`
        WITH stamp AS (SELECT ${databaseClock} AS recorded_at)
        INSERT INTO jungle.pending_reference_jobs (transaction_id, pending_since, expires_at, created_at, next_attempt_at)
        SELECT ?, recorded_at, recorded_at + ?::bigint * interval '1 millisecond', recorded_at, recorded_at FROM stamp
        RETURNING pending_since
      `, [transactionId, ttlMs]);
      return instantFromDatabase(row.pending_since);
    },
    async find(transactionId: string) {
      const row = await sql<PendingReferenceRecord>("jungle.pending_reference_jobs").where({ transaction_id: transactionId }).first();
      return row && pendingReferenceFromRecord(row);
    },
  };
}
