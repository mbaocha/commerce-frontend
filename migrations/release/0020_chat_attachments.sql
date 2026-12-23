CREATE TABLE public."chat_attachment_storage" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"bucket" text NOT NULL,
	"environment" text NOT NULL,
	CONSTRAINT "chat_attachment_storage_one" CHECK ("chat_attachment_storage"."singleton")
);
--> statement-breakpoint
CREATE TABLE public."chat_attachments" (
	"organization_id" integer NOT NULL,
	"id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"channel" text DEFAULT 'web' NOT NULL,
	"state" text DEFAULT 'received' NOT NULL,
	"content_revision" integer DEFAULT 1 NOT NULL,
	"state_version" integer DEFAULT 1 NOT NULL,
	"type" text NOT NULL,
	"bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	"pages" integer NOT NULL,
	"object_key" text NOT NULL,
	"text_key" text,
	"extracted_chars" integer DEFAULT 0 NOT NULL,
	"retention_class" text DEFAULT 'conversation' NOT NULL,
	"upload" uuid NOT NULL,
	"input_sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"sent_at" timestamp with time zone,
	"bound_ordinal" integer,
	"delete_reason" text,
	"delete_requested_at" timestamp with time zone,
	"core_deleted_at" timestamp with time zone,
	"purged_at" timestamp with time zone,
	"last_put_at" timestamp with time zone,
	"puts_started" integer DEFAULT 0 NOT NULL,
	"puts_confirmed" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "chat_attachments_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "chat_attachment_state" CHECK ("chat_attachments"."state" IN ('received', 'stored')),
	CONSTRAINT "chat_attachment_type" CHECK ("chat_attachments"."type" IN ('pdf', 'png', 'jpeg')),
	CONSTRAINT "chat_attachment_reason" CHECK (("chat_attachments"."delete_reason" IS NULL) = ("chat_attachments"."delete_requested_at" IS NULL)),
	CONSTRAINT "chat_attachment_deleted" CHECK ("chat_attachments"."purged_at" IS NULL OR "chat_attachments"."core_deleted_at" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE public."organization_speech_settings" ADD COLUMN "attachments" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "chat_attachment_upload" ON public."chat_attachments" USING btree ("organization_id","conversation_id","actor_id","upload");--> statement-breakpoint
CREATE INDEX "chat_attachment_scope" ON public."chat_attachments" USING btree ("organization_id","conversation_id");--> statement-breakpoint
CREATE INDEX "chat_attachment_due" ON public."chat_attachments" USING btree ("expires_at") WHERE "chat_attachments"."delete_requested_at" IS NULL;--> statement-breakpoint
CREATE INDEX "chat_attachment_intent" ON public."chat_attachments" USING btree ("delete_requested_at") WHERE "chat_attachments"."delete_requested_at" IS NOT NULL AND "chat_attachments"."purged_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "chat_attachment_object" ON public."chat_attachments" USING btree ("object_key");
--> statement-breakpoint
ALTER TABLE public.chat_usage DROP CONSTRAINT chat_usage_capability_check;
--> statement-breakpoint
ALTER TABLE public.chat_usage ADD CONSTRAINT chat_usage_capability_check CHECK (capability IN ('input', 'inference', 'referral', 'email', 'upload'));
--> statement-breakpoint
-- Per table: the runtime records and updates attachments but never removes a row (operator cleanup does),
-- and can only read which bucket deletion is allowed to touch (operator --init-storage writes it).
GRANT SELECT, INSERT, UPDATE ON public.chat_attachments TO dcart_app;
--> statement-breakpoint
GRANT SELECT ON public.chat_attachment_storage TO dcart_app;
