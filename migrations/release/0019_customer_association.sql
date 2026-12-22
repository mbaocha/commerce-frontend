ALTER TABLE "chat_visitor_grants" ADD COLUMN "customer_binding_id" uuid;--> statement-breakpoint
ALTER TABLE "chat_visitor_grants" ADD COLUMN "provider_session_digest" text;--> statement-breakpoint
ALTER TABLE "chat_visitor_grants" ADD CONSTRAINT "chat_grant_association_pair" CHECK (("chat_visitor_grants"."customer_binding_id" IS NULL) = ("chat_visitor_grants"."provider_session_digest" IS NULL));--> statement-breakpoint
ALTER TABLE "chat_visitor_grants" ADD CONSTRAINT "chat_grant_session_digest_format" CHECK ("chat_visitor_grants"."provider_session_digest" ~ '^[0-9a-f]{64}$');--> statement-breakpoint
ALTER TABLE "chat_visitor_grants" ADD CONSTRAINT "chat_grant_association_requires_upgrade" CHECK ("chat_visitor_grants"."customer_binding_id" IS NULL OR "chat_visitor_grants"."customer_upgraded_at" IS NOT NULL);--> statement-breakpoint
-- A grant upgraded before associations were stored has no provable owner: revoke it, never guess one.
UPDATE "chat_visitor_grants" SET "revoked_at" = clock_timestamp()
WHERE "customer_upgraded_at" IS NOT NULL AND "customer_binding_id" IS NULL AND "revoked_at" IS NULL;--> statement-breakpoint
ALTER TABLE "chat_visitor_grants" ADD CONSTRAINT "chat_grant_active_upgrade_complete" CHECK ("chat_visitor_grants"."revoked_at" IS NOT NULL OR "chat_visitor_grants"."customer_upgraded_at" IS NULL OR ("chat_visitor_grants"."customer_binding_id" IS NOT NULL AND "chat_visitor_grants"."provider_session_digest" IS NOT NULL));
