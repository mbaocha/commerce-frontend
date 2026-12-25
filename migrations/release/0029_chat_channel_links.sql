CREATE TABLE IF NOT EXISTS public."chat_channel_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" integer NOT NULL,
	"purpose" text NOT NULL,
	"secret_digest" text NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"superseded_at" timestamp with time zone,
	"endpoint_id" uuid,
	"endpoint_revision" uuid,
	"web_installation_id" uuid,
	"web_installation_revision" uuid,
	"conversation_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"binding_id" uuid,
	"session_digest" text,
	"session_ciphertext" text,
	"actor_expires_at" timestamp with time zone,
	"grant_conversation_id" uuid,
	"grant_actor_id" uuid,
	CONSTRAINT "chat_channel_link_purpose" CHECK ("chat_channel_links"."purpose" IN ('whatsapp_verify', 'join_whatsapp', 'join_web')),
	CONSTRAINT "chat_channel_link_secret_format" CHECK ("chat_channel_links"."secret_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "chat_channel_link_binding" CHECK ("chat_channel_links"."binding_id" IS NOT NULL OR "chat_channel_links"."purpose" IN ('join_whatsapp', 'whatsapp_verify')),
	CONSTRAINT "chat_channel_link_session_digest_format" CHECK ("chat_channel_links"."session_digest" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE public."chat_visitor_grants" DROP CONSTRAINT "chat_grant_association_pair";--> statement-breakpoint
ALTER TABLE public."chat_visitor_grants" DROP CONSTRAINT "chat_grant_active_upgrade_complete";--> statement-breakpoint
ALTER TABLE public."chat_visitor_grants" DROP CONSTRAINT "chat_grant_thread_plain";--> statement-breakpoint
ALTER TABLE public."chat_visitor_grants" ADD COLUMN "link_id" uuid;--> statement-breakpoint
ALTER TABLE public."chat_visitor_grants" ADD COLUMN "session_ciphertext" text;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "chat_channel_link_secret" ON public."chat_channel_links" USING btree ("secret_digest");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "chat_channel_link_actor" ON public."chat_channel_links" USING btree ("organization_id","actor_id","purpose");--> statement-breakpoint
ALTER TABLE public."chat_visitor_grants" ADD CONSTRAINT "chat_grant_association_pair" CHECK (CASE WHEN "chat_visitor_grants"."thread_id" IS NULL THEN ("chat_visitor_grants"."customer_binding_id" IS NULL) = ("chat_visitor_grants"."provider_session_digest" IS NULL) AND "chat_visitor_grants"."link_id" IS NULL AND "chat_visitor_grants"."session_ciphertext" IS NULL ELSE "chat_visitor_grants"."provider_session_digest" IS NULL AND ("chat_visitor_grants"."customer_binding_id" IS NULL) = ("chat_visitor_grants"."link_id" IS NULL) AND ("chat_visitor_grants"."customer_binding_id" IS NULL) = ("chat_visitor_grants"."session_ciphertext" IS NULL) END);--> statement-breakpoint
ALTER TABLE public."chat_visitor_grants" ADD CONSTRAINT "chat_grant_active_upgrade_complete" CHECK ("chat_visitor_grants"."revoked_at" IS NOT NULL OR "chat_visitor_grants"."customer_upgraded_at" IS NULL OR ("chat_visitor_grants"."customer_binding_id" IS NOT NULL AND ("chat_visitor_grants"."provider_session_digest" IS NOT NULL OR ("chat_visitor_grants"."thread_id" IS NOT NULL AND "chat_visitor_grants"."link_id" IS NOT NULL AND "chat_visitor_grants"."session_ciphertext" IS NOT NULL))));--> statement-breakpoint
ALTER TABLE public."chat_visitor_grants" ADD CONSTRAINT "chat_grant_thread_plain" CHECK ("chat_visitor_grants"."thread_id" IS NULL OR ("chat_visitor_grants"."binding_digest" IS NULL AND "chat_visitor_grants"."mailbox_id" IS NULL AND "chat_visitor_grants"."alert_activated_at" IS NULL AND NOT "chat_visitor_grants"."email_alerts" AND NOT "chat_visitor_grants"."allow_recovery"));
--> statement-breakpoint
-- ADR-012 Phase 6 6E-b. No foreign keys. A bound WhatsApp thread grant is proved by link_id and session_ciphertext.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.chat_channel_links TO dcart_app;
