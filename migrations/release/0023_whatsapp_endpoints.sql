ALTER TABLE public.chat_installations ADD COLUMN "channel" text DEFAULT 'web' NOT NULL;
--> statement-breakpoint
ALTER TABLE public.chat_installations ALTER COLUMN "origin" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE public.chat_installations ADD CONSTRAINT "chat_installation_channel" UNIQUE("organization_id","id","channel");
--> statement-breakpoint
ALTER TABLE public.chat_installations ADD CONSTRAINT "chat_channel" CHECK ("chat_installations"."channel" IN ('web', 'whatsapp'));
--> statement-breakpoint
ALTER TABLE public.chat_installations ADD CONSTRAINT "chat_channel_origin" CHECK (("chat_installations"."channel" = 'web') = ("chat_installations"."origin" IS NOT NULL));
--> statement-breakpoint
CREATE TABLE public."whatsapp_endpoints" (
	"organization_id" integer NOT NULL,
	"installation_id" uuid NOT NULL,
	"channel" text DEFAULT 'whatsapp' NOT NULL,
	"phone_number_id" text NOT NULL,
	"waba_id" text NOT NULL,
	"app_ref" text NOT NULL,
	"credential_ref" text NOT NULL,
	"display_name" text NOT NULL,
	"display_phone_number" text,
	"production" boolean DEFAULT true NOT NULL,
	"consent_mode" text,
	"qualification" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"web_installation_id" uuid,
	"web_channel" text DEFAULT 'web' NOT NULL,
	"active" boolean DEFAULT false NOT NULL,
	"revision" uuid NOT NULL,
	CONSTRAINT "whatsapp_endpoints_organization_id_installation_id_pk" PRIMARY KEY("organization_id","installation_id"),
	CONSTRAINT "whatsapp_endpoint_channel" CHECK ("whatsapp_endpoints"."channel" = 'whatsapp'),
	CONSTRAINT "whatsapp_endpoint_web_channel" CHECK ("whatsapp_endpoints"."web_channel" = 'web'),
	CONSTRAINT "whatsapp_endpoint_phone_number_id" CHECK ("whatsapp_endpoints"."phone_number_id" ~ '^[0-9]{1,32}$'),
	CONSTRAINT "whatsapp_endpoint_waba_id" CHECK ("whatsapp_endpoints"."waba_id" ~ '^[0-9]{1,32}$'),
	CONSTRAINT "whatsapp_endpoint_app_ref" CHECK ("whatsapp_endpoints"."app_ref" ~ '^[a-z0-9][a-z0-9_-]{0,31}$'),
	CONSTRAINT "whatsapp_endpoint_credential_ref" CHECK ("whatsapp_endpoints"."credential_ref" ~ '^wa-[a-z0-9][a-z0-9_-]{0,60}$'),
	CONSTRAINT "whatsapp_endpoint_display_name" CHECK (length("whatsapp_endpoints"."display_name") BETWEEN 1 AND 128),
	CONSTRAINT "whatsapp_endpoint_display_phone_number" CHECK ("whatsapp_endpoints"."display_phone_number" ~ '^[+][0-9]{6,15}$'),
	CONSTRAINT "whatsapp_endpoint_consent_mode" CHECK ("whatsapp_endpoints"."consent_mode" IN ('notice', 'explicit'))
);
--> statement-breakpoint
ALTER TABLE public.whatsapp_endpoints ADD CONSTRAINT "whatsapp_endpoint_installation" FOREIGN KEY ("organization_id","installation_id","channel") REFERENCES public."chat_installations"("organization_id","id","channel");
--> statement-breakpoint
ALTER TABLE public.whatsapp_endpoints ADD CONSTRAINT "whatsapp_endpoint_web_installation" FOREIGN KEY ("organization_id","web_installation_id","web_channel") REFERENCES public."chat_installations"("organization_id","id","channel");
--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_endpoint_active_number" ON public.whatsapp_endpoints USING btree ("phone_number_id") WHERE "whatsapp_endpoints"."active";
--> statement-breakpoint
-- Routing authority: the runtime only reads it; the operator command writes it.
GRANT SELECT ON public.whatsapp_endpoints TO dcart_app;
