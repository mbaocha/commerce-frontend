BEGIN;

-- Remove old constraint that still expects room_type/extra
ALTER TABLE catalog_items DROP CONSTRAINT IF EXISTS catalog_items_type_check;

-- Update legacy rows to the canonical domain value
UPDATE catalog_items
SET type = 'reservation'
WHERE type IN ('room_type', 'extra');

-- Recreate the enum with only service/reservation
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'catalog_item_type_enum') THEN
    CREATE TYPE catalog_item_type_enum_new AS ENUM ('service', 'reservation');
    ALTER TABLE catalog_items
      ALTER COLUMN type TYPE catalog_item_type_enum_new
      USING type::text::catalog_item_type_enum_new;
    DROP TYPE catalog_item_type_enum;
    ALTER TYPE catalog_item_type_enum_new RENAME TO catalog_item_type_enum;
  END IF;
END$$;

-- Re-add a check (optional, enum already constrains)
ALTER TABLE catalog_items
  ADD CONSTRAINT catalog_items_type_check
  CHECK (type IN ('service', 'reservation'));

COMMIT;