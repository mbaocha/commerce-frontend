ALTER TABLE public."chat_visitor_grants" ALTER COLUMN "token_digest" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE public."chat_visitor_grants" ADD COLUMN "thread_id" uuid;
--> statement-breakpoint
ALTER TABLE public."chat_visitor_grants" ADD COLUMN "core_revision" bigint;
--> statement-breakpoint
ALTER TABLE public."whatsapp_deliveries" ADD COLUMN "reply_ordinal" bigint;
--> statement-breakpoint
ALTER TABLE public."whatsapp_deliveries" ADD COLUMN "unaltered" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE public."whatsapp_events" ADD COLUMN "dispatch_conversation_id" uuid;
--> statement-breakpoint
ALTER TABLE public."whatsapp_events" ADD COLUMN "dispatch_actor_id" uuid;
--> statement-breakpoint
ALTER TABLE public."whatsapp_events" ADD COLUMN "dispatch_revision" bigint;
--> statement-breakpoint
ALTER TABLE public."whatsapp_events" ADD COLUMN "dispatch_retry_id" uuid;
--> statement-breakpoint
ALTER TABLE public."whatsapp_events" ADD COLUMN "dispatch_count" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE public."whatsapp_events" ADD COLUMN "dispatch_restarted" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE public."whatsapp_threads" ADD COLUMN "address_sent_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE public."whatsapp_threads" ADD COLUMN "notice_version" text;
--> statement-breakpoint
ALTER TABLE public."chat_visitor_grants" ADD CONSTRAINT "chat_visitor_thread" FOREIGN KEY ("organization_id","installation_id","thread_id") REFERENCES public."whatsapp_threads"("organization_id","installation_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "chat_visitor_live_thread" ON public."chat_visitor_grants" USING btree ("organization_id","installation_id","thread_id") WHERE "chat_visitor_grants"."thread_id" IS NOT NULL AND "chat_visitor_grants"."revoked_at" IS NULL;
--> statement-breakpoint
ALTER TABLE public."chat_visitor_grants" ADD CONSTRAINT "chat_grant_one_holder" CHECK (("chat_visitor_grants"."token_digest" IS NULL) <> ("chat_visitor_grants"."thread_id" IS NULL));
--> statement-breakpoint
ALTER TABLE public."chat_visitor_grants" ADD CONSTRAINT "chat_grant_thread_plain" CHECK ("chat_visitor_grants"."thread_id" IS NULL OR ("chat_visitor_grants"."customer_upgraded_at" IS NULL AND "chat_visitor_grants"."customer_binding_id" IS NULL AND "chat_visitor_grants"."binding_digest" IS NULL AND "chat_visitor_grants"."mailbox_id" IS NULL AND "chat_visitor_grants"."alert_activated_at" IS NULL AND NOT "chat_visitor_grants"."email_alerts" AND NOT "chat_visitor_grants"."allow_recovery"));
--> statement-breakpoint
-- The dispatch record is whole or absent, and counts the calls that may have reached Core.
ALTER TABLE public."whatsapp_events" ADD CONSTRAINT "whatsapp_event_dispatch" CHECK (("whatsapp_events"."dispatch_count" = 0 AND "whatsapp_events"."dispatch_conversation_id" IS NULL AND "whatsapp_events"."dispatch_actor_id" IS NULL AND "whatsapp_events"."dispatch_retry_id" IS NULL AND "whatsapp_events"."dispatch_revision" IS NULL) OR ("whatsapp_events"."dispatch_count" > 0 AND "whatsapp_events"."dispatch_conversation_id" IS NOT NULL AND "whatsapp_events"."dispatch_actor_id" IS NOT NULL AND "whatsapp_events"."dispatch_retry_id" IS NOT NULL));
