BEGIN;

CREATE TABLE IF NOT EXISTS knowledge_documents (
  id               SERIAL PRIMARY KEY,
  org_id           INT NOT NULL,
  name             VARCHAR(255) NOT NULL,
  file_url         TEXT NOT NULL,
  file_type        VARCHAR(20) NOT NULL CHECK (file_type IN ('pdf', 'docx', 'txt')),
  file_size_bytes  INTEGER NOT NULL,
  status           VARCHAR(20) NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'processing', 'indexed', 'failed')),
  error            TEXT,
  chunk_count      INTEGER,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS knowledge_documents_org_idx
  ON knowledge_documents (org_id);

CREATE INDEX IF NOT EXISTS knowledge_documents_org_status_idx
  ON knowledge_documents (org_id, status);

CREATE TRIGGER update_knowledge_documents_updated_at
  BEFORE UPDATE ON knowledge_documents
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

COMMIT;
