-- NULL is unclassified legacy or staged material. Only explicit common scope uses {}.
ALTER TABLE public.knowledge_documents
  ADD COLUMN service_ids integer[],
  ADD COLUMN comparison boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT knowledge_document_scope CHECK (
    (service_ids IS NULL AND NOT comparison)
    OR (service_ids IS NOT NULL AND coalesce(array_ndims(service_ids), 1) = 1
      AND array_position(service_ids, NULL) IS NULL AND 0 < ALL(service_ids)
      AND (NOT comparison OR cardinality(service_ids) >= 2))
  );
