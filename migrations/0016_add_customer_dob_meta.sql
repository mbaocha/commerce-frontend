-- Add dob and meta columns to customers table for guest requirements
-- dob: Date of birth for primary guest (stored as DATE)
-- meta: JSONB column for customer-level attributes (address, ID type, ID number, ID notes)

DO $$
BEGIN
  -- Add dob column if it doesn't exist
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns 
    WHERE table_name = 'customers' AND column_name = 'dob'
  ) THEN
    ALTER TABLE customers ADD COLUMN dob DATE;
  END IF;

  -- Add meta column if it doesn't exist
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns 
    WHERE table_name = 'customers' AND column_name = 'meta'
  ) THEN
    ALTER TABLE customers ADD COLUMN meta JSONB DEFAULT '{}'::jsonb NOT NULL;
  END IF;
END
$$;

