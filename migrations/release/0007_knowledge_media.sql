ALTER TABLE public.service_images
  ALTER COLUMN service_id DROP NOT NULL,
  ADD CONSTRAINT knowledge_image_no_option CHECK (service_id IS NOT NULL OR field_name IS NULL);

ALTER TABLE public.knowledge_documents
  DROP CONSTRAINT knowledge_documents_file_type_check,
  ADD COLUMN media_revision uuid,
  ADD COLUMN description text,
  ADD COLUMN transcript text,
  ADD COLUMN alt text,
  ADD CONSTRAINT knowledge_documents_file_type_check CHECK (
    (file_type IN ('pdf','docx','txt') AND media_revision IS NULL AND description IS NULL AND transcript IS NULL AND alt IS NULL)
    OR (media_revision IS NOT NULL AND description IS NOT NULL AND length(trim(description)) > 0
      AND service_ids IS NOT NULL AND status = 'indexed' AND coalesce(chunk_count, 0) > 0 AND (
        (file_type = 'image' AND transcript IS NULL AND alt IS NOT NULL AND length(trim(alt)) BETWEEN 1 AND 300
          AND file_url ~ '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$')
        OR (file_type = 'video' AND alt IS NULL
          AND file_url ~ '^https://(www[.]youtube[.]com/watch[?]v=[A-Za-z0-9_-]{11}|vimeo[.]com/[1-9][0-9]{0,15})$')
      ))
  );
