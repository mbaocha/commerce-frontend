ALTER TABLE "chat_attachments" DROP CONSTRAINT "chat_attachment_state";--> statement-breakpoint
ALTER TABLE "chat_attachments" ADD COLUMN "state_retry" uuid;--> statement-breakpoint
ALTER TABLE "chat_attachments" ADD COLUMN "state_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "chat_attachments" ADD CONSTRAINT "chat_attachment_state" CHECK ("chat_attachments"."state" IN ('received', 'stored', 'processing', 'ready', 'failed', 'unknown'));