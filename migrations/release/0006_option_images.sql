ALTER TABLE public.catalog_items ADD COLUMN option_image_revision uuid;
ALTER TABLE public.service_images ADD COLUMN field_name text, ADD COLUMN option_value text,
  ADD COLUMN publication_revision uuid,
  ADD CONSTRAINT option_image_identity CHECK (
    (field_name IS NULL AND option_value IS NULL AND publication_revision IS NULL)
    OR (field_name IS NOT NULL AND field_name <> '' AND option_value IS NOT NULL AND option_value <> '' AND publication_revision IS NOT NULL)
  );
DROP INDEX public.service_image_current;
CREATE UNIQUE INDEX service_image_current ON public.service_images (organization_id, service_id) WHERE status = 'current' AND field_name IS NULL;
CREATE UNIQUE INDEX option_image_current ON public.service_images (organization_id, service_id, field_name, option_value) WHERE status = 'current' AND field_name IS NOT NULL;
