-- Durable marker of a verified customer rotation: set once in the upgrade UPDATE, never cleared, no identity data.
-- A reopening customer host revokes this tenant's unrevoked marked grants (ADR-011 D05-A.1, Phase 2 D2).
ALTER TABLE public."chat_visitor_grants" ADD COLUMN "customer_upgraded_at" timestamp with time zone;
