ALTER TABLE public.organization_entity_publications
    DROP CONSTRAINT organization_entity_publications_check,
    ADD CONSTRAINT organization_entity_publications_document_check CHECK (
        entity_configuration IS NULL OR (
            jsonb_typeof(entity_configuration) = 'object'
            AND entity_configuration -> 'schema_version' = '1'::jsonb
            AND entity_configuration ->> 'revision' = revision::text
            AND jsonb_typeof(entity_configuration -> 'entities') = 'object'
            AND jsonb_typeof(entity_configuration -> 'service_overrides') = 'object'
        ) IS TRUE
    );
