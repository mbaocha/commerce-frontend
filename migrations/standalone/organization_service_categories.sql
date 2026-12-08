ALTER TABLE public.organizations
  ADD COLUMN service_categories jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD CONSTRAINT organizations_service_categories_array
    CHECK (jsonb_typeof(service_categories) = 'array');
