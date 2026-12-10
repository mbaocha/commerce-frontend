-- Reconcile the recovered PostgreSQL 16 baseline to Commerce e1e3cef.

-- Remove legacy constraint that required staff_id for service bookings
ALTER TABLE bookings
DROP CONSTRAINT IF EXISTS bookings_check3;



-- Source: migrations/standalone/organization_entity_publications.sql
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

-- Source: migrations/standalone/organization_entity_publication_without_assignment.sql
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

-- Source: migrations/standalone/drop_organization_booking_domain.sql
DO $$
BEGIN
    SET LOCAL lock_timeout = '2s';
    LOCK TABLE public.organization_entity_publications IN ACCESS EXCLUSIVE MODE;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint AS constraint_record
        WHERE constraint_record.conrelid = 'public.organization_entity_publications'::regclass
          AND constraint_record.conname = 'organization_entity_publications_document_check'
          AND constraint_record.contype = 'c'
          AND constraint_record.convalidated
          AND NOT EXISTS (
              SELECT 1
              FROM pg_attribute AS attribute
              WHERE attribute.attrelid = constraint_record.conrelid
                AND attribute.attname = 'booking_domain'
                AND attribute.attnum = ANY (constraint_record.conkey)
          )
    ) THEN
        RAISE EXCEPTION 'Apply organization_entity_publication_without_assignment.sql before dropping booking_domain';
    END IF;

    ALTER TABLE public.organization_entity_publications DROP COLUMN booking_domain RESTRICT;
END
$$;

-- Source: migrations/standalone/organization_service_categories.sql
ALTER TABLE public.organizations
  ADD COLUMN service_categories jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD CONSTRAINT organizations_service_categories_array
    CHECK (jsonb_typeof(service_categories) = 'array');

-- Source: migrations/standalone/retire_service_name_index.sql
-- Service catalogue mutations validate category-qualified names under the organization lock.
-- Remove the historical service-only index, which also rejects names in distinct categories.
DROP INDEX IF EXISTS public.uniq_active_service_name;

-- Source: migrations/standalone/retire_quick_answers.sql
-- Run after existing authored answers have been preserved through tenant document
-- ingestion and source-row disposition has been approved.
LOCK TABLE public.faq_answers, public.faq_templates, public.knowledge_chunks IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.faq_answers)
     OR EXISTS (SELECT 1 FROM public.faq_templates)
     OR EXISTS (SELECT 1 FROM public.knowledge_chunks WHERE source_type = 'qa') THEN
    RAISE EXCEPTION 'Preserve and reconcile authored FAQ answers before retiring Quick Answers';
  END IF;
END
$$;

ALTER TABLE public.knowledge_chunks DROP CONSTRAINT knowledge_chunks_source_type_check;
ALTER TABLE public.knowledge_chunks ADD CONSTRAINT knowledge_chunks_source_type_check
  CHECK (source_type IN ('document', 'service', 'room'));
DROP TABLE public.faq_answers;
DROP TABLE public.faq_templates;

-- Source: migrations/standalone/organization_entity_publication_owner_actions.sql
-- Grant EXECUTE only to the trusted Commerce runtime role.
CREATE OR REPLACE FUNCTION public.lock_owner_entity_publication(
    target_org integer, operator_id text, active_clerk_org text,
    lock_catalogue boolean
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
    PERFORM 1 FROM public.organizations
      WHERE id = target_org AND clerk_org_id = active_clerk_org FOR UPDATE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;

    PERFORM 1 FROM public.organization_members
      WHERE organization_id = target_org AND clerk_user_id = operator_id AND role = 'owner'
      FOR SHARE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;

    IF lock_catalogue THEN
        PERFORM id FROM public.catalog_items WHERE organization_id = target_org ORDER BY id FOR UPDATE;
        PERFORM id FROM public.staff WHERE organization_id = target_org ORDER BY id FOR UPDATE;
        PERFORM ss.id FROM public.staff_services ss
          JOIN public.staff s ON s.id = ss.staff_id
          WHERE s.organization_id = target_org ORDER BY ss.id FOR SHARE OF ss;
    END IF;
    RETURN true;
END;
$$;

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
           OR next_document->'schema_version' IS DISTINCT FROM '1'::jsonb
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

REVOKE ALL ON FUNCTION public.lock_owner_entity_publication(integer, text, text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.commit_owner_entity_publication(integer, text, text, uuid, uuid, jsonb) FROM PUBLIC;

-- Role privileges mirror scripts/local-owner-publication.sql.
ALTER TABLE public.organization_entity_publications OWNER TO dcart_publication_owner;
ALTER FUNCTION public.lock_owner_entity_publication(integer, text, text, boolean) OWNER TO dcart_publication_owner;
ALTER FUNCTION public.commit_owner_entity_publication(integer, text, text, uuid, uuid, jsonb) OWNER TO dcart_publication_owner;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO dcart_app, dcart_publication_owner;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO dcart_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO dcart_app;
REVOKE ALL ON public.organization_entity_publications FROM PUBLIC, dcart_app;
GRANT SELECT ON public.organization_entity_publications TO dcart_app;
GRANT SELECT ON public.organizations, public.organization_members, public.catalog_items,
    public.staff, public.staff_services TO dcart_publication_owner;
GRANT UPDATE (id) ON public.organizations, public.organization_members, public.catalog_items,
    public.staff, public.staff_services TO dcart_publication_owner;
GRANT EXECUTE ON FUNCTION public.lock_owner_entity_publication(integer, text, text, boolean),
    public.commit_owner_entity_publication(integer, text, text, uuid, uuid, jsonb) TO dcart_app;
