CREATE TABLE public."chat_operator_access" (
	"organization_id" integer NOT NULL,
	"user_id" varchar(255) NOT NULL,
	"membership_id" varchar(255) NOT NULL,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"reply" boolean DEFAULT false NOT NULL,
	"triage" boolean DEFAULT false NOT NULL,
	"history" boolean DEFAULT false NOT NULL,
	"reassign" boolean DEFAULT false NOT NULL,
	CONSTRAINT "chat_operator_access_organization_id_user_id_pk" PRIMARY KEY("organization_id","user_id"),
	CONSTRAINT "chat_operator_principal" CHECK (length(btrim("chat_operator_access"."user_id")) > 0 AND length(btrim("chat_operator_access"."membership_id")) > 0)
);
--> statement-breakpoint
ALTER TABLE public."chat_operator_access" ADD CONSTRAINT "chat_operator_access_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON public.chat_operator_access TO dcart_app;
