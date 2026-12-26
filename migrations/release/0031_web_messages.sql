CREATE TABLE IF NOT EXISTS public."chat_web_messages" (
	"organization_id" integer NOT NULL,
	"conversation_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"token" uuid DEFAULT gen_random_uuid() NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "chat_web_message_pk" PRIMARY KEY("organization_id","conversation_id","actor_id")
);
--> statement-breakpoint
ALTER TABLE public."whatsapp_events" ADD COLUMN "dispatch_others" text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "chat_web_message_age" ON public."chat_web_messages" USING btree ("recorded_at");--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.chat_web_messages TO dcart_app;
