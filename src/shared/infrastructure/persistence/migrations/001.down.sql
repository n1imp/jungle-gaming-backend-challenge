SET LOCAL search_path = jungle, pg_catalog;

DROP TABLE outbox_rearm_audit;
DROP TABLE pending_reference_jobs;
DROP TABLE outbox_messages;
DROP TABLE inbox_messages;
DROP TABLE wallet_ledger_entries;
DROP TABLE wager_transactions;
DROP TABLE wallets;

DROP FUNCTION protect_job_history();
DROP FUNCTION protect_outbox_history();
DROP FUNCTION protect_inbox_history();
DROP FUNCTION protect_wager_history();
DROP FUNCTION reject_history_mutation();
DROP FUNCTION valid_result_snapshot(jsonb, text, text, text, text, text);
DROP FUNCTION valid_rejection_code(text);
DROP FUNCTION valid_millisecond_timestamp(timestamptz);
DROP FUNCTION valid_business_id(text);
