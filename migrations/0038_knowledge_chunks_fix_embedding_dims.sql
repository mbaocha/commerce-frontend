BEGIN;

-- Drop HNSW index before altering column type
DROP INDEX IF EXISTS knowledge_chunks_embedding_idx;

-- Fix: voyage-3-lite produces 512 dimensions, not 1024
ALTER TABLE knowledge_chunks
  ALTER COLUMN embedding TYPE vector(512);

-- Recreate HNSW index with correct dimensions
CREATE INDEX knowledge_chunks_embedding_idx
  ON knowledge_chunks
  USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

COMMIT;
