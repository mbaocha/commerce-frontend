-- Run after existing authored answers have been preserved through tenant document
-- ingestion and source-row disposition has been approved.
BEGIN;
LOCK TABLE public.faq_answers IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.faq_answers WHERE btrim(answer) <> '') THEN
    RAISE EXCEPTION 'Preserve and reconcile authored FAQ answers before retiring Quick Answers';
  END IF;
END
$$;

DELETE FROM public.knowledge_chunks WHERE source_type = 'qa';
ALTER TABLE public.knowledge_chunks DROP CONSTRAINT knowledge_chunks_source_type_check;
ALTER TABLE public.knowledge_chunks ADD CONSTRAINT knowledge_chunks_source_type_check
  CHECK (source_type IN ('document', 'service', 'room'));
DROP TABLE public.faq_answers;
DROP TABLE public.faq_templates;
COMMIT;
