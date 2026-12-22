-- ADR-012 Phase 1 (1E): business-wide human-interaction capabilities on the revisioned chat assistance row.
-- Additive, disabled by default (absent row = both disabled). Not consumed until Phase 3 binds them.
ALTER TABLE public."chat_categories" ADD COLUMN "enquiry_enabled" boolean DEFAULT false NOT NULL, ADD COLUMN "takeover_enabled" boolean DEFAULT false NOT NULL;
