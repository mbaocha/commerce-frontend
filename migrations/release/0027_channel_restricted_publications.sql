-- ADR-012 Phase 6 6H: publication version 4 (channel restriction flag). Replaces the definitions of
-- 0022 with 4 added to the document check, the owner commit and the typed-writer guard.
-- 0026 belongs to 6F-1 (voice). Its journal index is positional until 6F-1 is integrated.
ALTER TABLE public.organization_entity_publications
    DROP CONSTRAINT organization_entity_publications_document_check,
    ADD CONSTRAINT organization_entity_publications_document_check CHECK (
        entity_configuration IS NULL OR (
            jsonb_typeof(entity_configuration) = 'object'
            AND entity_configuration -> 'schema_version' IN ('1'::jsonb, '2'::jsonb, '3'::jsonb, '4'::jsonb)
            AND entity_configuration ->> 'revision' = revision::text
            AND jsonb_typeof(entity_configuration -> 'entities') = 'object'
            AND jsonb_typeof(entity_configuration -> 'service_overrides') = 'object'
        ) IS TRUE
    );
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.commit_owner_entity_publication(
    target_org integer, operator_id text, active_clerk_org text,
    expected_revision uuid, next_revision uuid, next_document jsonb
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
    current_revision uuid;
BEGIN
    IF NOT public.lock_owner_entity_publication(
        target_org, operator_id, active_clerk_org, next_document IS NOT NULL
    ) THEN
        RETURN 'forbidden';
    END IF;

    SELECT revision INTO current_revision
      FROM public.organization_entity_publications WHERE organization_id = target_org;
    IF current_revision IS DISTINCT FROM expected_revision THEN
        RETURN 'stale';
    END IF;

    IF next_revision IS NULL OR next_revision = current_revision OR
       (next_document IS NOT NULL AND (
           jsonb_typeof(next_document) IS DISTINCT FROM 'object'
           OR (next_document->'schema_version' IN ('1'::jsonb, '2'::jsonb, '3'::jsonb, '4'::jsonb)) IS NOT TRUE
           OR next_document->>'revision' IS DISTINCT FROM next_revision::text
       )) THEN
        RETURN 'invalid';
    END IF;

    INSERT INTO public.organization_entity_publications AS publication (organization_id, revision, entity_configuration)
      VALUES (target_org, next_revision, next_document)
      ON CONFLICT (organization_id) DO UPDATE
      SET revision = EXCLUDED.revision, entity_configuration = EXCLUDED.entity_configuration;
    RETURN 'published';
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.guard_typed_publication() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF OLD.entity_configuration->'schema_version' IN ('2'::jsonb, '3'::jsonb, '4'::jsonb)
       AND current_setting('dialogcart.publication_revision', true) IS DISTINCT FROM OLD.revision::text THEN
        RAISE EXCEPTION 'This writer cannot replace typed service requirements';
    END IF;
    RETURN NEW;
END;
$$;
