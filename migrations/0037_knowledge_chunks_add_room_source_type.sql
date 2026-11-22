BEGIN;

ALTER TABLE knowledge_chunks
  DROP CONSTRAINT IF EXISTS knowledge_chunks_source_type_check;

ALTER TABLE knowledge_chunks
  ADD CONSTRAINT knowledge_chunks_source_type_check
  CHECK (source_type IN ('document', 'qa', 'service', 'room'));

COMMIT;
