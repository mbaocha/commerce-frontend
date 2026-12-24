CREATE TABLE public."whatsapp_deliveries" (
	"organization_id" integer NOT NULL,
	"installation_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"part" integer NOT NULL,
	"content" "bytea",
	"content_key_id" text,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"lease_token" uuid,
	"lease_until" timestamp with time zone,
	"provider_digest" text,
	"provider_key_id" text,
	"error_code" integer,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"accepted_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"read_at" timestamp with time zone,
	"final_at" timestamp with time zone,
	CONSTRAINT "whatsapp_deliveries_organization_id_installation_id_id_pk" PRIMARY KEY("organization_id","installation_id","id"),
	CONSTRAINT "whatsapp_delivery_state" CHECK ("whatsapp_deliveries"."state" IN ('pending', 'sending', 'accepted', 'sent', 'delivered', 'read', 'unknown', 'failed', 'expired')),
	CONSTRAINT "whatsapp_delivery_content_key" CHECK (("whatsapp_deliveries"."content" IS NULL) = ("whatsapp_deliveries"."content_key_id" IS NULL)),
	CONSTRAINT "whatsapp_delivery_content_held" CHECK ("whatsapp_deliveries"."content" IS NULL OR "whatsapp_deliveries"."state" IN ('pending', 'sending')),
	CONSTRAINT "whatsapp_delivery_provider_key" CHECK (("whatsapp_deliveries"."provider_digest" IS NULL) = ("whatsapp_deliveries"."provider_key_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE public."whatsapp_events" (
	"organization_id" integer NOT NULL,
	"installation_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"message_digest" text NOT NULL,
	"digest_key_id" text NOT NULL,
	"seq" bigserial NOT NULL,
	"kind" text NOT NULL,
	"content_type" text NOT NULL,
	"content" "bytea",
	"content_key_id" text,
	"sent_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"state" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"lease_token" uuid,
	"lease_until" timestamp with time zone,
	"outcome" text,
	"settled_at" timestamp with time zone,
	CONSTRAINT "whatsapp_events_organization_id_installation_id_id_pk" PRIMARY KEY("organization_id","installation_id","id"),
	CONSTRAINT "whatsapp_event_kind" CHECK ("whatsapp_events"."kind" IN ('message', 'identity_change')),
	CONSTRAINT "whatsapp_event_content_type" CHECK ("whatsapp_events"."content_type" IN ('text', 'unsupported')),
	CONSTRAINT "whatsapp_event_state" CHECK ("whatsapp_events"."state" IN ('pending', 'claimed', 'done', 'failed', 'expired')),
	CONSTRAINT "whatsapp_event_identity_change" CHECK ("whatsapp_events"."kind" <> 'identity_change' OR "whatsapp_events"."state" = 'done'),
	CONSTRAINT "whatsapp_event_content_key" CHECK (("whatsapp_events"."content" IS NULL) = ("whatsapp_events"."content_key_id" IS NULL)),
	CONSTRAINT "whatsapp_event_content_held" CHECK ("whatsapp_events"."content" IS NULL OR "whatsapp_events"."state" IN ('pending', 'claimed')),
	CONSTRAINT "whatsapp_event_lease" CHECK (("whatsapp_events"."state" = 'claimed') = ("whatsapp_events"."lease_token" IS NOT NULL AND "whatsapp_events"."lease_until" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE public."whatsapp_threads" (
	"organization_id" integer NOT NULL,
	"installation_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"user_digest" text NOT NULL,
	"digest_key_id" text NOT NULL,
	"address" "bytea",
	"address_key_id" text,
	"retired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "whatsapp_threads_organization_id_installation_id_id_pk" PRIMARY KEY("organization_id","installation_id","id"),
	CONSTRAINT "whatsapp_thread_address_key" CHECK (("whatsapp_threads"."address" IS NULL) = ("whatsapp_threads"."address_key_id" IS NULL)),
	CONSTRAINT "whatsapp_thread_retired" CHECK (("whatsapp_threads"."retired_at" IS NULL) = ("whatsapp_threads"."address" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE public."whatsapp_deliveries" ADD CONSTRAINT "whatsapp_delivery_endpoint" FOREIGN KEY ("organization_id","installation_id") REFERENCES "public"."whatsapp_endpoints"("organization_id","installation_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE public."whatsapp_deliveries" ADD CONSTRAINT "whatsapp_delivery_event" FOREIGN KEY ("organization_id","installation_id","event_id") REFERENCES "public"."whatsapp_events"("organization_id","installation_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE public."whatsapp_deliveries" ADD CONSTRAINT "whatsapp_delivery_thread" FOREIGN KEY ("organization_id","installation_id","thread_id") REFERENCES "public"."whatsapp_threads"("organization_id","installation_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE public."whatsapp_events" ADD CONSTRAINT "whatsapp_event_endpoint" FOREIGN KEY ("organization_id","installation_id") REFERENCES "public"."whatsapp_endpoints"("organization_id","installation_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE public."whatsapp_events" ADD CONSTRAINT "whatsapp_event_thread" FOREIGN KEY ("organization_id","installation_id","thread_id") REFERENCES "public"."whatsapp_threads"("organization_id","installation_id","id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE public."whatsapp_threads" ADD CONSTRAINT "whatsapp_thread_endpoint" FOREIGN KEY ("organization_id","installation_id") REFERENCES "public"."whatsapp_endpoints"("organization_id","installation_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_delivery_part" ON public."whatsapp_deliveries" USING btree ("organization_id","installation_id","event_id","part");--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_delivery_provider" ON public."whatsapp_deliveries" USING btree ("organization_id","installation_id","provider_digest") WHERE "whatsapp_deliveries"."provider_digest" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "whatsapp_delivery_claim" ON public."whatsapp_deliveries" USING btree ("state","available_at");--> statement-breakpoint
CREATE INDEX "whatsapp_delivery_order" ON public."whatsapp_deliveries" USING btree ("organization_id","installation_id","thread_id");--> statement-breakpoint
CREATE INDEX "whatsapp_delivery_age" ON public."whatsapp_deliveries" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_event_message" ON public."whatsapp_events" USING btree ("organization_id","installation_id","message_digest");--> statement-breakpoint
CREATE INDEX "whatsapp_event_claim" ON public."whatsapp_events" USING btree ("state","available_at");--> statement-breakpoint
CREATE INDEX "whatsapp_event_order" ON public."whatsapp_events" USING btree ("organization_id","installation_id","thread_id","seq");--> statement-breakpoint
CREATE INDEX "whatsapp_event_age" ON public."whatsapp_events" USING btree ("received_at");--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_thread_live_user" ON public."whatsapp_threads" USING btree ("organization_id","installation_id","user_digest") WHERE "whatsapp_threads"."retired_at" IS NULL;
--> statement-breakpoint
-- The runtime role reads and writes transport rows. It never removes a thread: identity
-- tombstones outlive their messages until the retention batch.
GRANT SELECT, INSERT, UPDATE ON public.whatsapp_threads TO dcart_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.whatsapp_events, public.whatsapp_deliveries TO dcart_app;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE public.whatsapp_events_seq_seq TO dcart_app;
