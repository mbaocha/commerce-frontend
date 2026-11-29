BEGIN;

-- Existing bookings can have offline refunds with no surviving local record.
ALTER TABLE bookings ADD COLUMN refund_balance_verified boolean NOT NULL DEFAULT false;

CREATE TABLE service_refund_operations (
  id serial PRIMARY KEY,
  receipt_id integer NOT NULL UNIQUE REFERENCES idempotency_records(id) ON DELETE CASCADE,
  organization_id integer NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  booking_id integer NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  cancellation_id integer,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0 AND amount_minor <= 9999999999),
  currency varchar(3) NOT NULL,
  method varchar(50) NOT NULL,
  notes text,
  updated_by varchar(255),
  payment_id integer,
  provider_key uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  stripe_account varchar(255),
  stripe_payment_intent_id varchar(255),
  stripe_charge_id varchar(255),
  provider_ref varchar(255) UNIQUE,
  status varchar(20) NOT NULL CHECK (status IN ('pending', 'processed', 'failed')),
  created_at timestamp NOT NULL DEFAULT now(),
  processed_at timestamp
);

CREATE INDEX service_refund_operations_booking_idx ON service_refund_operations (organization_id, booking_id);

-- Service operations never overwrite historical cancellation evidence.
CREATE VIEW dashboard_refund_records AS
SELECT id, organization_id, booking_type, booking_id, cancellation_type,
       refund_amount, refund_amount_minor, refund_currency, refund_status,
       processor_ref AS refund_method, processor_ref, notes,
       processed_at, updated_by, cancelled_at AS submitted_at,
       CASE WHEN booking_type = 'service' THEN COALESCE(processed_at, cancelled_at) ELSE cancelled_at END AS transaction_at
FROM cancellations
WHERE booking_type <> 'service' OR refund_status IN ('processed', 'failed')
   OR refund_amount_minor <> 0 OR refund_amount <> 0 OR processor_ref IS NOT NULL
UNION ALL
SELECT -id, organization_id, 'service', booking_id, NULL,
       amount_minor::numeric / 100, amount_minor, currency, status, method, provider_ref, notes,
       processed_at, updated_by, created_at, COALESCE(processed_at, created_at)
FROM service_refund_operations;

COMMIT;
