ALTER TABLE "chat_operator_access" ADD COLUMN "email_alert_grant" uuid;--> statement-breakpoint
ALTER TABLE "chat_operator_access" ADD COLUMN "alert_revision" uuid DEFAULT gen_random_uuid() NOT NULL;