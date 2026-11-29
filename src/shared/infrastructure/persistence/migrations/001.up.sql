SET LOCAL search_path = jungle, pg_catalog;

CREATE FUNCTION valid_business_id(value text) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog
AS $$ SELECT octet_length(value) BETWEEN 1 AND 128 $$;

CREATE FUNCTION valid_millisecond_timestamp(value timestamptz) RETURNS boolean
LANGUAGE sql STABLE STRICT SET search_path = pg_catalog
AS $$ SELECT isfinite(value) AND value = date_trunc('milliseconds', value) $$;

CREATE FUNCTION valid_rejection_code(value text) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog
AS $$
  SELECT value COLLATE "C" IN (
    'WALLET_NOT_FOUND', 'WALLET_PLAYER_MISMATCH', 'WALLET_CURRENCY_MISMATCH', 'INSUFFICIENT_FUNDS',
    'REVERSAL_INSUFFICIENT_FUNDS', 'BALANCE_LIMIT_EXCEEDED', 'SELF_REFERENCE', 'REFERENCE_KIND_MISMATCH',
    'REFERENCE_SCOPE_MISMATCH', 'REFERENCE_NOT_FOUND', 'REFERENCE_NOT_PROCESSED_TIMEOUT', 'REFERENCE_TERMINAL_INVALID',
    'REVERSAL_AMOUNT_MISMATCH', 'REVERSAL_ALREADY_APPLIED', 'BET_ALREADY_COMPENSATED'
  )
$$;

CREATE FUNCTION valid_result_snapshot(
  value jsonb, transaction_id text, expected_status text, code text, resolved_wallet_id text, currency text
) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog
AS $$
  SELECT COALESCE(
    jsonb_typeof(value) = 'object'
    AND value - ARRAY['snapshotVersion', 'transactionId', 'status', 'result', 'failureCode', 'balance'] = '{}'::jsonb
    AND value->'snapshotVersion' = '1'::jsonb
    AND value->'transactionId' = to_jsonb(transaction_id)
    AND value->'status' = to_jsonb(expected_status)
    AND value->'result' = to_jsonb(CASE expected_status
      WHEN 'PROCESSED' THEN 'SUCCESS'
      WHEN 'PENDING_REFERENCE' THEN 'ACCEPTED'
      WHEN 'REJECTED' THEN 'BUSINESS_REJECTION'
      WHEN 'FAILED' THEN 'PERMANENT_FAILURE'
    END)
    AND CASE WHEN code IS NULL THEN NOT (value ? 'failureCode') ELSE value->'failureCode' = to_jsonb(code) END
    AND (NOT (value ? 'balance') OR (
      resolved_wallet_id IS NOT NULL
      AND jsonb_typeof(value->'balance') = 'object'
      AND (value->'balance') - ARRAY['amount', 'currency'] = '{}'::jsonb
      AND value->'balance'->'currency' = to_jsonb(currency)
      AND jsonb_typeof(value->'balance'->'amount') = 'string'
      AND value->'balance'->>'amount' COLLATE "C" ~ '^(0|[1-9][0-9]{0,17})\.[0-9]{2}$'
    )), false
  )
$$;

CREATE TABLE wallets (
  id text COLLATE "C" NOT NULL,
  player_id text COLLATE "C" NOT NULL,
  currency text COLLATE "C" NOT NULL,
  balance_minor numeric NOT NULL,
  version bigint NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CONSTRAINT pk_wallets PRIMARY KEY (id),
  CONSTRAINT uq_wallet_player_currency UNIQUE (player_id, currency),
  CONSTRAINT uq_wallet_id_player_currency UNIQUE (id, player_id, currency),
  CONSTRAINT uq_wallet_id_currency UNIQUE (id, currency),
  CONSTRAINT ck_wallet_ids CHECK (valid_business_id(id) AND valid_business_id(player_id)),
  CONSTRAINT ck_wallet_currency CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT ck_wallet_balance_minor CHECK (
    balance_minor BETWEEN 0 AND 99999999999999999999 AND balance_minor = trunc(balance_minor)
  ),
  CONSTRAINT ck_wallet_version_safe CHECK (version BETWEEN 1 AND 9007199254740991),
  CONSTRAINT ck_wallet_timestamps CHECK (valid_millisecond_timestamp(created_at) AND valid_millisecond_timestamp(updated_at))
);

CREATE TABLE wager_transactions (
  id text COLLATE "C" NOT NULL,
  requested_wallet_id text COLLATE "C" NOT NULL,
  requested_player_id text COLLATE "C" NOT NULL,
  resolved_wallet_id text COLLATE "C",
  currency text COLLATE "C" NOT NULL,
  amount_minor numeric NOT NULL,
  origin text COLLATE "C" NOT NULL,
  kind text COLLATE "C" NOT NULL,
  status text COLLATE "C" NOT NULL,
  provider_id text COLLATE "C",
  external_transaction_id text COLLATE "C",
  round_id text COLLATE "C",
  game_id text COLLATE "C",
  reference_external_transaction_id text COLLATE "C",
  idempotency_key text COLLATE "C",
  payload_hash text COLLATE "C",
  hash_version smallint,
  initial_result jsonb,
  terminal_result jsonb,
  reference_transaction_id text COLLATE "C",
  failure_code text COLLATE "C",
  created_at timestamptz NOT NULL,
  processed_at timestamptz,
  CONSTRAINT pk_wager_transactions PRIMARY KEY (id),
  CONSTRAINT uq_wager_resolved_wallet_currency UNIQUE (id, resolved_wallet_id, currency),
  CONSTRAINT fk_wager_resolved_wallet_player_currency FOREIGN KEY (resolved_wallet_id, requested_player_id, currency)
    REFERENCES wallets (id, player_id, currency) MATCH SIMPLE ON UPDATE NO ACTION ON DELETE NO ACTION,
  CONSTRAINT fk_wager_reference_transaction FOREIGN KEY (reference_transaction_id)
    REFERENCES wager_transactions (id) ON UPDATE NO ACTION ON DELETE NO ACTION,
  CONSTRAINT ck_wager_ids CHECK (
    valid_business_id(id) AND valid_business_id(requested_wallet_id) AND valid_business_id(requested_player_id)
    AND (provider_id IS NULL OR valid_business_id(provider_id))
    AND (external_transaction_id IS NULL OR valid_business_id(external_transaction_id))
    AND (round_id IS NULL OR valid_business_id(round_id))
    AND (game_id IS NULL OR valid_business_id(game_id))
    AND (reference_external_transaction_id IS NULL OR valid_business_id(reference_external_transaction_id))
  ),
  CONSTRAINT ck_wager_currency CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT ck_wager_amount_minor CHECK (
    amount_minor <= 99999999999999999999 AND amount_minor = trunc(amount_minor)
    AND (amount_minor > 0 OR (kind = 'LOSS' AND amount_minor = 0))
  ),
  CONSTRAINT ck_wager_resolved_wallet_is_requested CHECK (
    resolved_wallet_id IS NULL OR resolved_wallet_id = requested_wallet_id
  ),
  CONSTRAINT ck_wager_origin_identity CHECK (
    (origin = 'EXTERNAL' AND kind IN ('BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')
      AND provider_id IS NOT NULL AND external_transaction_id IS NOT NULL AND round_id IS NOT NULL AND game_id IS NOT NULL
      AND idempotency_key IS NOT NULL AND idempotency_key ~ '^[A-Za-z0-9][A-Za-z0-9._~:-]{0,127}$'
      AND payload_hash IS NOT NULL AND payload_hash ~ '^[a-f0-9]{64}$'
      AND hash_version IS NOT NULL AND hash_version = 1)
    OR (origin = 'INTERNAL_OPENING' AND kind = 'OPENING' AND status = 'PROCESSED'
      AND provider_id IS NULL AND external_transaction_id IS NULL AND round_id IS NULL AND game_id IS NULL
      AND idempotency_key IS NULL AND payload_hash IS NULL AND hash_version IS NULL
      AND reference_external_transaction_id IS NULL AND reference_transaction_id IS NULL)
  ),
  CONSTRAINT ck_wager_references CHECK (
    (kind <> 'BET' OR reference_external_transaction_id IS NULL)
    AND (kind NOT IN ('REFUND', 'ROLLBACK') OR reference_external_transaction_id IS NOT NULL)
    AND (status <> 'PENDING_REFERENCE' OR reference_external_transaction_id IS NOT NULL)
    AND (reference_transaction_id IS NULL OR (reference_external_transaction_id IS NOT NULL AND reference_transaction_id <> id))
    AND (status <> 'PROCESSED' OR reference_external_transaction_id IS NULL OR reference_transaction_id IS NOT NULL)
  ),
  CONSTRAINT ck_wager_status CHECK (
    (status IN ('PENDING', 'PENDING_REFERENCE') AND failure_code IS NULL AND processed_at IS NULL)
    OR (status = 'PROCESSED' AND resolved_wallet_id IS NOT NULL AND failure_code IS NULL AND processed_at IS NOT NULL)
    OR (status = 'REJECTED' AND failure_code IS NOT NULL AND valid_rejection_code(failure_code) AND processed_at IS NULL
      AND (resolved_wallet_id IS NULL OR failure_code NOT IN (
        'WALLET_NOT_FOUND', 'WALLET_PLAYER_MISMATCH', 'WALLET_CURRENCY_MISMATCH'
      )))
    OR (status = 'FAILED' AND failure_code IS NOT NULL AND failure_code = 'PERMANENT_PROCESSING_FAILURE' AND processed_at IS NULL)
  ),
  CONSTRAINT ck_wager_snapshots CHECK (
    CASE
      WHEN origin = 'INTERNAL_OPENING' OR status = 'PENDING' THEN initial_result IS NULL AND terminal_result IS NULL
      WHEN status = 'PENDING_REFERENCE' THEN
        valid_result_snapshot(initial_result, id, status, NULL, resolved_wallet_id, currency) AND terminal_result IS NULL
      ELSE valid_result_snapshot(terminal_result, id, status, failure_code, resolved_wallet_id, currency)
        AND ((initial_result IS NOT NULL AND initial_result = terminal_result)
          OR valid_result_snapshot(initial_result, id, 'PENDING_REFERENCE', NULL, resolved_wallet_id, currency))
    END
  ),
  CONSTRAINT ck_wager_timestamps CHECK (valid_millisecond_timestamp(created_at) AND (processed_at IS NULL OR valid_millisecond_timestamp(processed_at)))
);

CREATE UNIQUE INDEX uq_internal_opening_wallet ON wager_transactions (resolved_wallet_id)
  WHERE origin = 'INTERNAL_OPENING';
CREATE UNIQUE INDEX uq_external_provider_transaction ON wager_transactions (provider_id, external_transaction_id)
  WHERE origin = 'EXTERNAL';
CREATE UNIQUE INDEX uq_external_provider_idempotency_key ON wager_transactions (provider_id, idempotency_key)
  WHERE origin = 'EXTERNAL';
CREATE UNIQUE INDEX uq_processed_reversal_reference_kind ON wager_transactions (reference_transaction_id, kind)
  WHERE status = 'PROCESSED' AND kind IN ('REFUND', 'ROLLBACK');
CREATE INDEX ix_wager_reference ON wager_transactions (reference_transaction_id);

CREATE TABLE wallet_ledger_entries (
  id text COLLATE "C" NOT NULL,
  wallet_id text COLLATE "C" NOT NULL,
  transaction_id text COLLATE "C" NOT NULL,
  currency text COLLATE "C" NOT NULL,
  direction text COLLATE "C" NOT NULL,
  amount_minor numeric NOT NULL,
  balance_before_minor numeric NOT NULL,
  balance_after_minor numeric NOT NULL,
  wallet_version bigint NOT NULL,
  created_at timestamptz NOT NULL,
  CONSTRAINT pk_wallet_ledger_entries PRIMARY KEY (id),
  CONSTRAINT uq_ledger_transaction UNIQUE (transaction_id),
  CONSTRAINT uq_ledger_wallet_version UNIQUE (wallet_id, wallet_version),
  CONSTRAINT fk_ledger_wallet_currency FOREIGN KEY (wallet_id, currency)
    REFERENCES wallets (id, currency) ON UPDATE NO ACTION ON DELETE NO ACTION,
  CONSTRAINT fk_ledger_wager_wallet_currency FOREIGN KEY (transaction_id, wallet_id, currency)
    REFERENCES wager_transactions (id, resolved_wallet_id, currency) ON UPDATE NO ACTION ON DELETE NO ACTION,
  CONSTRAINT ck_ledger_id CHECK (valid_business_id(id)),
  CONSTRAINT ck_ledger_wallet_version CHECK (wallet_version BETWEEN 1 AND 9007199254740991),
  CONSTRAINT ck_ledger_amount_minor CHECK (
    amount_minor BETWEEN 1 AND 99999999999999999999 AND amount_minor = trunc(amount_minor)
  ),
  CONSTRAINT ck_ledger_balance_equation CHECK (
    balance_before_minor BETWEEN 0 AND 99999999999999999999 AND balance_before_minor = trunc(balance_before_minor)
    AND balance_after_minor BETWEEN 0 AND 99999999999999999999 AND balance_after_minor = trunc(balance_after_minor)
    AND ((direction = 'DEBIT' AND balance_before_minor - amount_minor = balance_after_minor)
      OR (direction = 'CREDIT' AND balance_before_minor + amount_minor = balance_after_minor))
  ),
  CONSTRAINT ck_ledger_timestamp CHECK (valid_millisecond_timestamp(created_at))
);

CREATE TABLE inbox_messages (
  consumer_name text COLLATE "C" NOT NULL,
  message_id text COLLATE "C" NOT NULL,
  payload_hash text COLLATE "C" NOT NULL,
  hash_version smallint NOT NULL DEFAULT 1,
  received_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds', clock_timestamp()),
  disposition text COLLATE "C",
  processed_at timestamptz,
  outcome_code text COLLATE "C",
  transaction_id text COLLATE "C",
  CONSTRAINT pk_inbox_messages PRIMARY KEY (consumer_name, message_id),
  CONSTRAINT ck_inbox_ids CHECK (valid_business_id(consumer_name) AND valid_business_id(message_id)
    AND (transaction_id IS NULL OR valid_business_id(transaction_id))),
  CONSTRAINT ck_inbox_hash CHECK (hash_version = 1 AND payload_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT ck_inbox_completion CHECK (
    (disposition IS NULL AND processed_at IS NULL AND outcome_code IS NULL AND transaction_id IS NULL)
    OR (disposition IS NOT NULL AND processed_at IS NOT NULL AND outcome_code IS NOT NULL AND (
      (disposition = 'ACK' AND outcome_code IN (
        'PROCESSED', 'PENDING_REFERENCE', 'REJECTED', 'IDEMPOTENCY_CONFLICT', 'EXTERNAL_TRANSACTION_CONFLICT'
      )) OR (disposition = 'DLQ' AND outcome_code = 'PERMANENT_PROCESSING_FAILURE')
    ))
  ),
  CONSTRAINT ck_inbox_timestamps CHECK (valid_millisecond_timestamp(received_at) AND (processed_at IS NULL OR valid_millisecond_timestamp(processed_at)))
);

CREATE TABLE outbox_messages (
  id text COLLATE "C" NOT NULL,
  aggregate_id text COLLATE "C" NOT NULL,
  event_type text COLLATE "C" NOT NULL,
  payload jsonb NOT NULL,
  occurred_at timestamptz NOT NULL,
  destination text COLLATE "C" NOT NULL,
  message_group_id text COLLATE "C" NOT NULL,
  dedup_id text COLLATE "C" NOT NULL,
  enqueued_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds', statement_timestamp()),
  attempts bigint NOT NULL DEFAULT 0,
  retry_generation bigint NOT NULL DEFAULT 0,
  total_claims bigint NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds', statement_timestamp()),
  lease_token text COLLATE "C",
  lease_until timestamptz,
  published_at timestamptz,
  exhausted_at timestamptz,
  last_error_code text COLLATE "C",
  CONSTRAINT pk_outbox_messages PRIMARY KEY (id),
  CONSTRAINT ck_outbox_ids CHECK (valid_business_id(id) AND valid_business_id(aggregate_id)
    AND (lease_token IS NULL OR valid_business_id(lease_token))),
  CONSTRAINT ck_outbox_enqueue CHECK (
    event_type IN ('WagerTransactionProcessed', 'WagerTransactionRejected', 'WagerTransactionPendingReference', 'WalletBalanceChanged')
    AND jsonb_typeof(payload) = 'object'
    AND destination = 'wager-events.fifo'
    AND octet_length(message_group_id) BETWEEN 1 AND 128
    AND dedup_id = encode(sha256(convert_to(id, 'UTF8')), 'hex')
  ),
  CONSTRAINT ck_outbox_counters CHECK (attempts BETWEEN 0 AND 8 AND retry_generation >= 0 AND total_claims >= attempts),
  CONSTRAINT ck_outbox_lease CHECK ((lease_token IS NULL) = (lease_until IS NULL)),
  CONSTRAINT ck_outbox_terminal CHECK (
    (published_at IS NULL OR exhausted_at IS NULL)
    AND ((published_at IS NULL AND exhausted_at IS NULL) OR lease_token IS NULL)
    AND (exhausted_at IS NULL OR attempts = 8)
  ),
  CONSTRAINT ck_outbox_error CHECK (last_error_code IS NULL OR last_error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  CONSTRAINT ck_outbox_timestamps CHECK (
    valid_millisecond_timestamp(occurred_at) AND valid_millisecond_timestamp(enqueued_at) AND valid_millisecond_timestamp(next_attempt_at)
    AND (lease_until IS NULL OR valid_millisecond_timestamp(lease_until))
    AND (published_at IS NULL OR valid_millisecond_timestamp(published_at))
    AND (exhausted_at IS NULL OR valid_millisecond_timestamp(exhausted_at))
  )
);

CREATE INDEX ix_outbox_due ON outbox_messages (next_attempt_at, enqueued_at, id)
  WHERE published_at IS NULL AND exhausted_at IS NULL;

CREATE TABLE pending_reference_jobs (
  transaction_id text COLLATE "C" NOT NULL,
  pending_since timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL,
  attempts bigint NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL,
  lease_token text COLLATE "C",
  lease_until timestamptz,
  completed_at timestamptz,
  blocked_at timestamptz,
  last_error_code text COLLATE "C",
  CONSTRAINT pk_pending_reference_jobs PRIMARY KEY (transaction_id),
  CONSTRAINT fk_job_transaction FOREIGN KEY (transaction_id)
    REFERENCES wager_transactions (id) ON UPDATE NO ACTION ON DELETE NO ACTION,
  CONSTRAINT ck_job_deadline CHECK (expires_at > pending_since),
  CONSTRAINT ck_job_attempts CHECK (attempts >= 0),
  CONSTRAINT ck_job_lease CHECK (
    (lease_token IS NULL) = (lease_until IS NULL) AND (lease_token IS NULL OR valid_business_id(lease_token))
  ),
  CONSTRAINT ck_job_terminal CHECK (
    (completed_at IS NULL OR blocked_at IS NULL)
    AND ((completed_at IS NULL AND blocked_at IS NULL) OR lease_token IS NULL)
    AND (blocked_at IS NULL OR last_error_code IS NOT NULL)
  ),
  CONSTRAINT ck_job_error CHECK (last_error_code IS NULL OR last_error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  CONSTRAINT ck_job_timestamps CHECK (
    valid_millisecond_timestamp(pending_since) AND valid_millisecond_timestamp(expires_at) AND valid_millisecond_timestamp(created_at) AND valid_millisecond_timestamp(next_attempt_at)
    AND (lease_until IS NULL OR valid_millisecond_timestamp(lease_until))
    AND (completed_at IS NULL OR valid_millisecond_timestamp(completed_at))
    AND (blocked_at IS NULL OR valid_millisecond_timestamp(blocked_at))
  )
);

CREATE INDEX ix_reference_job_due ON pending_reference_jobs (next_attempt_at, expires_at, transaction_id)
  WHERE completed_at IS NULL AND blocked_at IS NULL;

CREATE TABLE outbox_rearm_audit (
  event_id text COLLATE "C" NOT NULL,
  actor_id text COLLATE "C" NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds', clock_timestamp()),
  reason text NOT NULL,
  previous_generation bigint NOT NULL,
  new_generation bigint NOT NULL,
  CONSTRAINT pk_outbox_rearm_audit PRIMARY KEY (event_id, new_generation),
  CONSTRAINT fk_rearm_event FOREIGN KEY (event_id)
    REFERENCES outbox_messages (id) ON UPDATE NO ACTION ON DELETE NO ACTION,
  CONSTRAINT ck_rearm_actor_reason CHECK (valid_business_id(actor_id) AND length(btrim(reason)) > 0),
  CONSTRAINT ck_rearm_generation CHECK (previous_generation >= 0 AND new_generation::numeric - 1 = previous_generation AND new_generation > 0),
  CONSTRAINT ck_rearm_timestamp CHECK (valid_millisecond_timestamp(requested_at))
);

CREATE FUNCTION reject_history_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = TG_NAME, MESSAGE = 'Append-only history';
END
$$;

CREATE TRIGGER trg_ledger_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON wallet_ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION reject_history_mutation();
CREATE TRIGGER trg_rearm_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON outbox_rearm_audit
  FOR EACH STATEMENT EXECUTE FUNCTION reject_history_mutation();

CREATE FUNCTION protect_wager_history() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IN ('PROCESSED', 'REJECTED', 'FAILED')
      AND NEW.initial_result IS DISTINCT FROM NEW.terminal_result THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = TG_NAME, MESSAGE = 'First terminal snapshots differ';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status IN ('PROCESSED', 'REJECTED', 'FAILED')
    OR (NEW.status <> OLD.status AND NOT (
      OLD.status = 'PENDING' OR (OLD.status = 'PENDING_REFERENCE' AND NEW.status IN ('PROCESSED', 'REJECTED', 'FAILED'))
    ))
    OR ROW(OLD.id, OLD.requested_wallet_id, OLD.requested_player_id, OLD.currency, OLD.amount_minor,
      OLD.origin, OLD.kind, OLD.provider_id, OLD.external_transaction_id, OLD.round_id, OLD.game_id,
      OLD.reference_external_transaction_id, OLD.idempotency_key, OLD.payload_hash, OLD.hash_version, OLD.created_at)
    IS DISTINCT FROM
    ROW(NEW.id, NEW.requested_wallet_id, NEW.requested_player_id, NEW.currency, NEW.amount_minor,
      NEW.origin, NEW.kind, NEW.provider_id, NEW.external_transaction_id, NEW.round_id, NEW.game_id,
      NEW.reference_external_transaction_id, NEW.idempotency_key, NEW.payload_hash, NEW.hash_version, NEW.created_at)
    OR (OLD.resolved_wallet_id IS NOT NULL AND NEW.resolved_wallet_id IS DISTINCT FROM OLD.resolved_wallet_id)
    OR (OLD.reference_transaction_id IS NOT NULL AND NEW.reference_transaction_id IS DISTINCT FROM OLD.reference_transaction_id)
    OR (OLD.initial_result IS NOT NULL AND NEW.initial_result IS DISTINCT FROM OLD.initial_result)
    OR (OLD.terminal_result IS NOT NULL AND NEW.terminal_result IS DISTINCT FROM OLD.terminal_result)
    OR (OLD.status = 'PENDING' AND NEW.status IN ('PROCESSED', 'REJECTED', 'FAILED')
      AND NEW.initial_result IS DISTINCT FROM NEW.terminal_result)
  THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = TG_NAME, MESSAGE = 'Invalid wager history update';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER trg_wager_history BEFORE INSERT OR UPDATE ON wager_transactions
  FOR EACH ROW EXECUTE FUNCTION protect_wager_history();

CREATE FUNCTION protect_inbox_history() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
BEGIN
  IF (TG_OP = 'INSERT' AND NEW.disposition IS NOT NULL) OR (TG_OP = 'UPDATE' AND (
    OLD.disposition IS NOT NULL OR NEW.disposition IS NULL
    OR ROW(OLD.consumer_name, OLD.message_id, OLD.payload_hash, OLD.hash_version, OLD.received_at)
    IS DISTINCT FROM ROW(NEW.consumer_name, NEW.message_id, NEW.payload_hash, NEW.hash_version, NEW.received_at)
  )) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = TG_NAME, MESSAGE = 'Invalid inbox history write';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER trg_inbox_history BEFORE INSERT OR UPDATE ON inbox_messages
  FOR EACH ROW EXECUTE FUNCTION protect_inbox_history();

CREATE FUNCTION protect_outbox_history() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.attempts = 0 AND NEW.retry_generation = 0 AND NEW.total_claims = 0 AND NEW.lease_token IS NULL
      AND NEW.published_at IS NULL AND NEW.exhausted_at IS NULL AND NEW.last_error_code IS NULL THEN
      RETURN NEW;
    END IF;
  ELSIF ROW(OLD.id, OLD.aggregate_id, OLD.event_type, OLD.payload, OLD.occurred_at,
      OLD.destination, OLD.message_group_id, OLD.dedup_id, OLD.enqueued_at)
    IS NOT DISTINCT FROM
    ROW(NEW.id, NEW.aggregate_id, NEW.event_type, NEW.payload, NEW.occurred_at,
      NEW.destination, NEW.message_group_id, NEW.dedup_id, NEW.enqueued_at)
    AND OLD.published_at IS NULL
    AND ((OLD.exhausted_at IS NULL AND NEW.retry_generation = OLD.retry_generation
      AND NEW.attempts >= OLD.attempts AND NEW.total_claims::numeric - OLD.total_claims = NEW.attempts::numeric - OLD.attempts)
      OR (OLD.exhausted_at IS NOT NULL AND NEW.exhausted_at IS NULL AND NEW.published_at IS NULL
        AND NEW.retry_generation::numeric - 1 = OLD.retry_generation AND NEW.attempts = 0
        AND NEW.total_claims = OLD.total_claims AND NEW.lease_token IS NULL AND NEW.last_error_code IS NULL))
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = TG_NAME, MESSAGE = 'Invalid outbox history write';
END
$$;

CREATE TRIGGER trg_outbox_history BEFORE INSERT OR UPDATE ON outbox_messages
  FOR EACH ROW EXECUTE FUNCTION protect_outbox_history();

CREATE FUNCTION protect_job_history() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog
AS $$
BEGIN
  IF ROW(OLD.transaction_id, OLD.pending_since, OLD.created_at, OLD.expires_at)
    IS DISTINCT FROM ROW(NEW.transaction_id, NEW.pending_since, NEW.created_at, NEW.expires_at)
    OR NEW.attempts < OLD.attempts OR OLD.completed_at IS NOT NULL OR OLD.blocked_at IS NOT NULL
  THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = TG_NAME, MESSAGE = 'Invalid pending reference history update';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER trg_job_history BEFORE UPDATE ON pending_reference_jobs
  FOR EACH ROW EXECUTE FUNCTION protect_job_history();

GRANT SELECT, INSERT ON wallets, wager_transactions, wallet_ledger_entries, inbox_messages,
  outbox_messages, pending_reference_jobs, outbox_rearm_audit TO jungle_runtime;
GRANT UPDATE (balance_minor, version, updated_at) ON wallets TO jungle_runtime;
GRANT UPDATE (resolved_wallet_id, reference_transaction_id, status, failure_code, processed_at, initial_result, terminal_result)
  ON wager_transactions TO jungle_runtime;
GRANT UPDATE (disposition, processed_at, outcome_code, transaction_id) ON inbox_messages TO jungle_runtime;
GRANT UPDATE (attempts, retry_generation, total_claims, next_attempt_at, lease_token, lease_until,
  published_at, exhausted_at, last_error_code) ON outbox_messages TO jungle_runtime;
GRANT UPDATE (attempts, next_attempt_at, lease_token, lease_until, completed_at, blocked_at, last_error_code)
  ON pending_reference_jobs TO jungle_runtime;
