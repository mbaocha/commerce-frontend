BEGIN;

-- pgvector is already enabled via migration 0020
-- NOTE: Voyage-3-lite produces 512 dimensions (corrected in migration 0038)

CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id           SERIAL PRIMARY KEY,
  org_id       INT NOT NULL,
  source_type  VARCHAR(20) NOT NULL CHECK (source_type IN ('document', 'qa', 'service')),
  source_id    INTEGER NOT NULL,
  content      TEXT NOT NULL,
  embedding    vector(1024) NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE
);

-- Fast org-scoped pre-filter before vector search (always applied)
CREATE INDEX IF NOT EXISTS knowledge_chunks_org_idx
  ON knowledge_chunks (org_id);

-- Filter by source for targeted deletes (e.g. re-index a single document)
CREATE INDEX IF NOT EXISTS knowledge_chunks_source_idx
  ON knowledge_chunks (org_id, source_type, source_id);

-- HNSW index for approximate nearest neighbour search
-- m=16, ef_construction=64 is a good default for this scale
CREATE INDEX IF NOT EXISTS knowledge_chunks_embedding_idx
  ON knowledge_chunks
  USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

COMMIT;
