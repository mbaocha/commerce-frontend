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
