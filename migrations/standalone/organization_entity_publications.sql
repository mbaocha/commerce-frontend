CREATE TABLE public.organization_entity_publications (
    organization_id integer PRIMARY KEY REFERENCES public.organizations (id) ON DELETE CASCADE,
    booking_domain text CHECK (booking_domain = 'service'),
    revision uuid NOT NULL,
    entity_configuration jsonb,
    CHECK (
        entity_configuration IS NULL OR (
            booking_domain = 'service'
            AND jsonb_typeof(entity_configuration) = 'object'
            AND entity_configuration -> 'schema_version' = '1'::jsonb
            AND entity_configuration ->> 'revision' = revision::text
            AND jsonb_typeof(entity_configuration -> 'entities') = 'object'
            AND jsonb_typeof(entity_configuration -> 'service_overrides') = 'object'
        ) IS TRUE
    )
);

REVOKE ALL ON public.organization_entity_publications FROM PUBLIC;
