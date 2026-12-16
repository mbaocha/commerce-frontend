-- Migration: Create audit_logs table
-- This migration creates the audit_logs table for tracking cancellation and refund actions

CREATE TABLE IF NOT EXISTS audit_logs (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL,
  action VARCHAR(50) NOT NULL,
  entity_type VARCHAR(20) NOT NULL,
  entity_id INT NOT NULL,
  user_id VARCHAR(255),
  metadata JSONB DEFAULT '{}'::jsonb NOT NULL,
  description TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS audit_logs_organization_idx ON audit_logs(organization_id);
CREATE INDEX IF NOT EXISTS audit_logs_entity_idx ON audit_logs(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS audit_logs_created_at_idx ON audit_logs(created_at);

-- Add comment to table
COMMENT ON TABLE audit_logs IS 'Audit trail for cancellation and refund actions';
COMMENT ON COLUMN audit_logs.action IS 'Action type: booking_cancelled, booking_refunded, refund_processed, refund_failed, cancellation_updated';
COMMENT ON COLUMN audit_logs.entity_type IS 'Entity type: booking, cancellation, refund';
COMMENT ON COLUMN audit_logs.entity_id IS 'ID of the entity (booking_id, cancellation_id, etc.)';
COMMENT ON COLUMN audit_logs.user_id IS 'Clerk user ID who performed the action';

