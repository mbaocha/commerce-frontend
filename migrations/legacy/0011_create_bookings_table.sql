CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE bookings (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL,
  customer_id INT NOT NULL,
  catalog_item_id INT NOT NULL,
  booking_type VARCHAR(20) NOT NULL,
  status VARCHAR(20) NOT NULL,
  total_amount NUMERIC(12,2) DEFAULT 0.00 NOT NULL,
  paid_amount NUMERIC(12,2) DEFAULT 0.00 NOT NULL,
  balance_due NUMERIC(12,2) DEFAULT 0.00 NOT NULL,
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  notes TEXT,
  meta JSONB DEFAULT '{}'::jsonb NOT NULL,
  staff_id INT GENERATED ALWAYS AS ((meta ->> 'staff_id')::INT) STORED,
  room_id INT GENERATED ALWAYS AS ((meta ->> 'room_id')::INT) STORED,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  CHECK (booking_type IN ('service','room')),
  CHECK (status IN ('pending','confirmed','completed','cancelled','checked_in','checked_out')),
  CHECK (ends_at > starts_at),
  CHECK (total_amount >= 0),
  CHECK (paid_amount >= 0),
  CHECK (balance_due >= 0),
  CHECK ((booking_type = 'service') OR staff_id IS NULL),
  CHECK ((booking_type = 'room') OR room_id IS NULL),
  CHECK ((booking_type <> 'service') OR staff_id IS NOT NULL),
  CHECK ((booking_type <> 'room') OR room_id IS NOT NULL),
  CONSTRAINT bookings_balance_consistency CHECK (balance_due = (total_amount - paid_amount)),
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE,
  FOREIGN KEY (catalog_item_id) REFERENCES catalog_items(id) ON DELETE CASCADE,
  FOREIGN KEY (staff_id) REFERENCES staff(id) ON DELETE SET NULL
);

CREATE INDEX bookings_organization_id_idx ON bookings(organization_id);
CREATE INDEX bookings_booking_type_idx ON bookings(booking_type);
CREATE INDEX bookings_status_idx ON bookings(status);
CREATE INDEX bookings_starts_at_idx ON bookings(starts_at);
CREATE INDEX bookings_ends_at_idx ON bookings(ends_at);
CREATE INDEX bookings_time_range_idx ON bookings USING GIST (tstzrange(starts_at, ends_at, '[)'));

ALTER TABLE bookings
  ADD CONSTRAINT bookings_staff_time_excl
    EXCLUDE USING gist (
      staff_id WITH =,
      tstzrange(starts_at, ends_at, '[)') WITH &&
    )
    WHERE (booking_type = 'service' AND staff_id IS NOT NULL);

ALTER TABLE bookings
  ADD CONSTRAINT bookings_room_time_excl
    EXCLUDE USING gist (
      room_id WITH =,
      tstzrange(starts_at, ends_at, '[)') WITH &&
    )
    WHERE (booking_type = 'room' AND room_id IS NOT NULL);

CREATE TRIGGER update_bookings_updated_at BEFORE UPDATE ON bookings
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

