ALTER TABLE "chat_attachments" ADD COLUMN "hold_key" text;--> statement-breakpoint
ALTER TABLE "chat_attachments" ADD COLUMN "held_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "chat_attachments" ADD COLUMN "hold_bound" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_attachments" ADD COLUMN "booking_id" integer;--> statement-breakpoint
ALTER TABLE "chat_attachments" ADD COLUMN "requirements" jsonb;--> statement-breakpoint
ALTER TABLE "chat_attachments" ADD COLUMN "retain_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "chat_attachments" ADD COLUMN "showable" text;--> statement-breakpoint
ALTER TABLE "chat_operator_access" ADD COLUMN "documents" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "chat_attachment_held" ON "chat_attachments" USING btree ("organization_id","hold_key") WHERE "chat_attachments"."hold_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "chat_attachment_booking" ON "chat_attachments" USING btree ("organization_id","booking_id") WHERE "chat_attachments"."booking_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_attachments" ADD CONSTRAINT "chat_attachment_showable" CHECK ("chat_attachments"."showable" IN ('yes', 'font', 'no'));--> statement-breakpoint
-- ADR-012 5C.4: publication schema version 3 (document requirements and per-field acknowledgement).
ALTER TABLE public.organization_entity_publications
    DROP CONSTRAINT organization_entity_publications_document_check,
    ADD CONSTRAINT organization_entity_publications_document_check CHECK (
        entity_configuration IS NULL OR (
            jsonb_typeof(entity_configuration) = 'object'
            AND entity_configuration -> 'schema_version' IN ('1'::jsonb, '2'::jsonb, '3'::jsonb)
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
           OR (next_document->'schema_version' IN ('1'::jsonb, '2'::jsonb, '3'::jsonb)) IS NOT TRUE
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
    IF OLD.entity_configuration->'schema_version' IN ('2'::jsonb, '3'::jsonb)
       AND current_setting('dialogcart.publication_revision', true) IS DISTINCT FROM OLD.revision::text THEN
        RAISE EXCEPTION 'This writer cannot replace typed service requirements';
    END IF;
    RETURN NEW;
END;
$$;
