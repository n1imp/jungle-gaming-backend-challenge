import type { Knex } from "knex";
import type { ReferenceJobs, ReferenceUpdate } from "../../application/reference-persistence";
import { isBusinessId } from "../../../financial/application/wager-command";
import {
  databaseClock, instantToDatabase, operationalCounter, safeCounter,
} from "../../../shared/infrastructure/persistence/postgres-values";
import { pendingReferenceFromRecord, type PendingReferenceRecord } from "./messaging-records";

const active = "completed_at IS NULL AND blocked_at IS NULL";
const available = (at: string) => `${active} AND next_attempt_at <= ${at}
  AND (lease_until IS NULL OR lease_until <= ${at})
  AND attempts < 9223372036854775807::bigint`;

function expectedStatus(update: ReferenceUpdate) {
  return update.action === "complete" ? ["PROCESSED", "REJECTED"] : ["PENDING_REFERENCE"];
}

export function referenceJobs(sql: Knex.Transaction, observeDetails = false): ReferenceJobs {
  const jobs = () => sql<PendingReferenceRecord>("jungle.pending_reference_jobs");
  return {
    async claim(token) {
      if (!isBusinessId(token)) throw new RangeError("Invalid reference lease token");
      const { rows: [row] } = await sql.raw<{ rows: PendingReferenceRecord[] }>(`
        WITH stamp AS (SELECT ${databaseClock} AS at),
        candidate AS (
          SELECT transaction_id FROM jungle.pending_reference_jobs
          WHERE ${available("(SELECT at FROM stamp)")}
          ORDER BY next_attempt_at, expires_at, transaction_id
          LIMIT 1 FOR UPDATE OF pending_reference_jobs SKIP LOCKED
        )
        UPDATE jungle.pending_reference_jobs AS job
        SET lease_token = ?, lease_until = stamp.at + interval '60 seconds', attempts = job.attempts + 1
        FROM stamp
        WHERE job.transaction_id = (SELECT transaction_id FROM candidate) AND ${available("stamp.at")}
        RETURNING job.*
      `, [token]);
      if (!row) return undefined;
      const job = pendingReferenceFromRecord(row);
      if (!observeDetails || job.attempts <= 1n) return job;
      const retryReason = row.last_error_code === "REFERENCE_RECHECK" ? "reference_recheck"
        : row.last_error_code === "REFERENCE_INFRASTRUCTURE" ? "reference_infrastructure" : "lease_expired";
      return { ...job, retryReason };
    },
    async confirmClaim(claim) {
      const row = await jobs().where({ transaction_id: claim.transactionId, lease_token: claim.token }).whereRaw(active)
        .andWhereRaw(`lease_until > ${databaseClock}`).first();
      return row && pendingReferenceFromRecord(row);
    },
    async lockAndRead(transactionId) {
      const row = await jobs().where({ transaction_id: transactionId }).forUpdate().first();
      return row && pendingReferenceFromRecord(row);
    },
    async update(claim, update) {
      const fields = { lease_token: null, lease_until: null };
      const values = update.action === "complete" ? { ...fields, completed_at: sql.raw(databaseClock), last_error_code: null }
        : update.action === "block" ? { ...fields, blocked_at: sql.raw(databaseClock), last_error_code: update.code }
        : update.action === "reschedule" ? { ...fields, next_attempt_at: instantToDatabase(update.dueAt), last_error_code: update.code }
        : fields;
      const count = await jobs().where({ transaction_id: claim.transactionId, lease_token: claim.token }).whereRaw(active)
        .andWhereRaw(`lease_until > ${databaseClock}`)
        .whereExists(sql("jungle.wager_transactions").select(sql.raw("1")).where("id", claim.transactionId)
          .whereIn("status", expectedStatus(update)))
        .update(values);
      return count === 1;
    },
    async backlog() {
      const { rows: [row] } = await sql.raw<{ rows: Record<string, string>[] }>(`
        WITH stamp AS (SELECT ${databaseClock} AS at)
        SELECT count(*) FILTER (WHERE ${active} AND expires_at <= stamp.at)::text AS overdue,
               count(*) FILTER (WHERE ${active} AND next_attempt_at <= stamp.at)::text AS due,
               count(*) FILTER (WHERE blocked_at IS NOT NULL)::text AS blocked,
               greatest(0, coalesce(extract(epoch FROM min(stamp.at) -
                 min(pending_since) FILTER (WHERE ${active})) * 1000, 0))::text AS oldest_ms
        FROM jungle.pending_reference_jobs, stamp
      `);
      return {
        overdue: operationalCounter(row.overdue), due: operationalCounter(row.due),
        blocked: operationalCounter(row.blocked), oldestPendingAgeMs: safeCounter(row.oldest_ms),
      };
    },
  };
}
