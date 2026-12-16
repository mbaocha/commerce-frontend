-- Idempotency records for Commerce mutation operations (Phase C: booking.cancel)

CREATE TABLE IF NOT EXISTS idempotency_records (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  operation VARCHAR(64) NOT NULL,
  idempotency_key VARCHAR(255) NOT NULL,
  request_fingerprint VARCHAR(64) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'processing',
  response JSONB,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT idempotency_records_status_check
    CHECK (status IN ('processing', 'completed', 'failed')),
  CONSTRAINT idempotency_records_scope_unique
    UNIQUE (organization_id, operation, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idempotency_records_org_op_idx
  ON idempotency_records (organization_id, operation);

COMMENT ON TABLE idempotency_records IS
  'Stores replayable results for idempotent Core mutations (e.g. booking.cancel)';
