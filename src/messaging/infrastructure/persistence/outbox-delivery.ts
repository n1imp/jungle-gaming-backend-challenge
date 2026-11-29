import type { Knex } from "knex";
import type { OutboxClaim, OutboxDeliveryRepository } from "../../application/outbox-persistence";
import { databaseClock, operationalCounter, safeCounter } from "../../../shared/infrastructure/persistence/postgres-values";
import type { OutboxRecord } from "./messaging-records";

const active = "published_at IS NULL AND exhausted_at IS NULL";
const available = "lease_until IS NULL OR lease_until <= stamp.at";
const maxBigint = "9223372036854775807::bigint";
const clearLease = { lease_token: null, lease_until: null };

export function outboxDeliveryRepository(sql: Knex.Transaction, observeDetails = false): OutboxDeliveryRepository {
  const rows = () => sql<OutboxRecord>("jungle.outbox_messages");
  const byClaim = ({ id, token, generation }: OutboxClaim) => rows()
    .where({ id, lease_token: token, retry_generation: generation.toString() })
    .whereRaw(active);
  const owned = (claim: OutboxClaim) => byClaim(claim).whereRaw(`lease_until > ${databaseClock}`);
  const lockClaim = (claim: OutboxClaim) => byClaim(claim).forUpdate().first("id");

  return {
    async claim(limit) {
      const { rows: claimed } = await sql.raw<{ rows: OutboxRecord[] }>(`
        WITH stamp AS (SELECT ${databaseClock} AS at),
        candidates AS (
          SELECT id FROM jungle.outbox_messages, stamp
          WHERE ${active} AND attempts < 8 AND total_claims < ${maxBigint}
            AND next_attempt_at <= stamp.at AND (${available})
          ORDER BY next_attempt_at, enqueued_at, id
          LIMIT ? FOR UPDATE OF outbox_messages SKIP LOCKED
        )
        UPDATE jungle.outbox_messages AS event
        SET lease_token = gen_random_uuid()::text, lease_until = ${databaseClock} + interval '60 seconds',
            attempts = event.attempts + 1, total_claims = event.total_claims + 1
        FROM candidates
        WHERE event.id = candidates.id
        RETURNING event.id, event.lease_token, event.retry_generation, event.attempts, event.last_error_code
      `, [limit]);
      return claimed.map(row => {
        const attempts = safeCounter(row.attempts, 1);
        return {
          id: row.id, token: row.lease_token!, generation: operationalCounter(row.retry_generation), attempts,
          ...(observeDetails && attempts > 1 && {
            retryReason: row.last_error_code === "SEND_UNCONFIRMED" ? "send_unconfirmed" as const : "lease_expired" as const,
          }),
        };
      });
    },
    async verify(claim) {
      const row = await owned(claim).first("destination", "message_group_id", "dedup_id",
        sql.raw("payload::text AS payload_text"), sql.raw("payload->>'correlationId' AS correlation_id")) as
        (Pick<OutboxRecord, "destination" | "message_group_id" | "dedup_id">
          & { payload_text: string; correlation_id: string | null }) | undefined;
      return row && {
        body: row.payload_text, destination: row.destination, groupId: row.message_group_id, dedupId: row.dedup_id,
        ...(observeDetails && row.correlation_id && { correlationId: row.correlation_id }),
      };
    },
    async publicationStatus({ id, token, generation }) {
      const row = await rows().where({ id }).first("published_at", "lease_token", "retry_generation", "exhausted_at",
        sql.raw(`lease_until > ${databaseClock} AS lease_active`)) as (OutboxRecord & { lease_active: boolean }) | undefined;
      if (row?.published_at) return "published";
      return row && !row.exhausted_at && row.lease_token === token &&
        operationalCounter(row.retry_generation) === generation && row.lease_active ? "owned" : "stale";
    },
    async markPublished(claim) {
      // The lease may expire while this statement waits on the row lock.
      if (!await lockClaim(claim)) return false;
      return await owned(claim).update({ ...clearLease, published_at: sql.raw(databaseClock), last_error_code: null }) === 1;
    },
    async reschedule(claim, seconds, stopping) {
      if (stopping?.aborted) return;
      if (!await lockClaim(claim)) return false;
      if (stopping?.aborted) return;
      const fields = { ...clearLease, last_error_code: "SEND_UNCONFIRMED" };
      const patch = claim.attempts === 8
        ? { ...fields, exhausted_at: sql.raw(databaseClock) }
        : { ...fields, next_attempt_at: sql.raw(`${databaseClock} + ? * interval '1 second'`, [seconds]) };
      return await owned(claim).update(patch) === 1;
    },
    async sweepExhausted(limit) {
      const result = await sql.raw<{ rowCount: number }>(`
        WITH stamp AS (SELECT ${databaseClock} AS at),
        candidates AS (
          SELECT id, retry_generation, lease_token FROM jungle.outbox_messages, stamp
          WHERE ${active} AND attempts = 8 AND (${available})
          ORDER BY next_attempt_at, enqueued_at, id
          LIMIT ? FOR UPDATE OF outbox_messages SKIP LOCKED
        )
        UPDATE jungle.outbox_messages AS event
        SET exhausted_at = ${databaseClock}, lease_token = NULL, lease_until = NULL,
            last_error_code = coalesce(event.last_error_code, 'FINAL_LEASE_EXPIRED')
        FROM candidates
        WHERE event.id = candidates.id AND event.retry_generation = candidates.retry_generation
          AND event.lease_token IS NOT DISTINCT FROM candidates.lease_token
          AND event.published_at IS NULL AND event.exhausted_at IS NULL
      `, [limit]);
      return result.rowCount;
    },
    async backlog() {
      const { rows: [row] } = await sql.raw<{ rows: { due: string; exhausted: string; oldest_ms: string }[] }>(`
        WITH stamp AS (SELECT ${databaseClock} AS at)
        SELECT count(*) FILTER (WHERE ${active} AND next_attempt_at <= stamp.at AND (${available}))::text AS due,
          count(*) FILTER (WHERE exhausted_at IS NOT NULL AND published_at IS NULL)::text AS exhausted,
          greatest(0, coalesce(extract(epoch FROM min(stamp.at)
            - min(enqueued_at) FILTER (WHERE published_at IS NULL)) * 1000, 0))::text AS oldest_ms
        FROM jungle.outbox_messages, stamp
      `);
      return {
        due: operationalCounter(row.due).toString(), exhausted: operationalCounter(row.exhausted).toString(),
        oldestUnpublishedAgeMs: safeCounter(row.oldest_ms),
      };
    },
    async rearm(id, actor, reason) {
      const [row] = await rows().where({ id }).whereNotNull("exhausted_at").whereNull("published_at")
        .whereRaw(`retry_generation < ${maxBigint}`)
        .update({
          ...clearLease, exhausted_at: null, last_error_code: null, attempts: "0",
          next_attempt_at: sql.raw(databaseClock), retry_generation: sql.raw("retry_generation + 1"),
        }).returning("retry_generation");
      if (!row) return false;
      const generation = operationalCounter(row.retry_generation);
      await sql("jungle.outbox_rearm_audit").insert({
        event_id: id, actor_id: actor, reason, previous_generation: (generation - 1n).toString(),
        new_generation: generation.toString(),
      });
      return true;
    },
  };
}
