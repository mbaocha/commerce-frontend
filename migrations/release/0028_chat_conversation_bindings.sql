CREATE TABLE IF NOT EXISTS "public"."chat_conversation_bindings" (
	"organization_id" integer NOT NULL,
	"conversation_id" uuid NOT NULL,
	"binding_id" uuid,
	CONSTRAINT "chat_conversation_bindings_primary" PRIMARY KEY("organization_id","conversation_id")
);
--> statement-breakpoint
-- ADR-012 Phase 6 6E-a. binding_id NULL means closed. No foreign key: a closed row outlives its binding.
-- The release runner backfills this table after the ledger commits.
GRANT SELECT, INSERT, UPDATE ON public.chat_conversation_bindings TO dcart_app;
