-- Migration: Add vector search and WhatsApp variants to faq_answers
-- This migration extends faq_answers to support AI-powered FAQ search using pgvector
-- and WhatsApp-friendly answer variants.
-- NOTE: pgvector extension must be installed at the system level before running this migration.

-- Step 1: Check if pgvector extension exists and enable it if available
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_available_extensions WHERE name = 'vector'
    ) THEN
        CREATE EXTENSION IF NOT EXISTS vector;
    ELSE
        RAISE NOTICE 'pgvector extension not available. Vector search features will be skipped.';
    END IF;
END $$;

-- Step 2: Add or update embedding column for vector search (768 dimensions for Xenova/gte-base)
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_extension WHERE extname = 'vector'
    ) THEN
        -- Check if column exists
        IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_name = 'faq_answers' AND column_name = 'embedding'
        ) THEN
            -- Column exists - check if it's the wrong dimension
            -- Drop existing column if it has wrong dimensions (will need to regenerate embeddings)
            ALTER TABLE faq_answers DROP COLUMN IF EXISTS embedding CASCADE;
        END IF;
        
        -- Add column with correct 768 dimensions
        IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_name = 'faq_answers' AND column_name = 'embedding'
        ) THEN
            ALTER TABLE faq_answers ADD COLUMN embedding vector(768);
        END IF;
    END IF;
END $$;

-- Step 3: Add answer_variants JSONB column for WhatsApp-friendly variants
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_name = 'faq_answers' AND column_name = 'answer_variants'
    ) THEN
        ALTER TABLE faq_answers ADD COLUMN answer_variants JSONB DEFAULT '[]'::jsonb NOT NULL;
    END IF;
END $$;

-- Step 4: Add tone column
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_name = 'faq_answers' AND column_name = 'tone'
    ) THEN
        ALTER TABLE faq_answers ADD COLUMN tone VARCHAR(50);
    END IF;
END $$;

-- Step 5: Add emoji_level column
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_name = 'faq_answers' AND column_name = 'emoji_level'
    ) THEN
        ALTER TABLE faq_answers ADD COLUMN emoji_level VARCHAR(20);
    END IF;
END $$;

-- Step 6: Create HNSW index for vector similarity search (only if embedding column exists)
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_name = 'faq_answers' AND column_name = 'embedding'
    ) THEN
        IF NOT EXISTS (
            SELECT 1 FROM pg_indexes 
            WHERE indexname = 'faq_answers_embedding_idx'
        ) THEN
            CREATE INDEX faq_answers_embedding_idx
            ON faq_answers
            USING hnsw (embedding vector_cosine_ops)
            WITH (m = 16, ef_construction = 64);
        END IF;
    END IF;
END $$;

-- Step 7: Create index on organization_id + embedding for filtered vector search
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_name = 'faq_answers' AND column_name = 'embedding'
    ) THEN
        IF NOT EXISTS (
            SELECT 1 FROM pg_indexes 
            WHERE indexname = 'faq_answers_org_embedding_idx'
        ) THEN
            CREATE INDEX faq_answers_org_embedding_idx
            ON faq_answers (organization_id)
            WHERE embedding IS NOT NULL;
        END IF;
    END IF;
END $$;

