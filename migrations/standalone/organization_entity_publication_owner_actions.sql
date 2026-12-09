-- Only a dedicated publication connection should receive EXECUTE on these routines.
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
