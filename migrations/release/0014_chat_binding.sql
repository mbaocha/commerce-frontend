ALTER TABLE public."chat_visitor_grants" ADD COLUMN "binding_revision" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE public."chat_visitor_grants" ADD COLUMN "mailbox_id" uuid;--> statement-breakpoint
ALTER TABLE public."chat_visitor_grants" ADD COLUMN "binding_digest" text;--> statement-breakpoint
ALTER TABLE public."chat_visitor_grants" ADD COLUMN "binding_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE public."chat_visitor_grants" ADD COLUMN "binding_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE public."chat_visitor_grants" ADD COLUMN "email_alerts" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE public."chat_visitor_grants" ADD COLUMN "allow_recovery" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "chat_visitor_mailbox" ON public."chat_visitor_grants" USING btree ("mailbox_id");
ALTER TABLE public.chat_visitor_grants ADD CONSTRAINT chat_binding_valid CHECK (
  binding_revision <> '00000000-0000-0000-0000-000000000000' AND (
    (num_nonnulls(mailbox_id,binding_digest,binding_verified_at,binding_until)=0 AND NOT email_alerts AND NOT allow_recovery)
    OR (num_nonnulls(mailbox_id,binding_digest,binding_verified_at,binding_until)=4 AND (email_alerts OR allow_recovery)
      AND mailbox_id <> '00000000-0000-0000-0000-000000000000' AND binding_digest ~ '^[0-9a-f]{64}$'
      AND binding_until > binding_verified_at AND binding_until <= binding_verified_at + interval '168 hours')
  )
);
