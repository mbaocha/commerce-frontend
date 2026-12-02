ALTER TABLE public.organizations
  ADD COLUMN IF NOT EXISTS entity_configuration jsonb;
