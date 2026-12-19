CREATE TABLE public."chat_installations" (
	"organization_id" integer NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"origin" text NOT NULL,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"verified_at" timestamp with time zone,
	CONSTRAINT "chat_installations_organization_id_id_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "chat_verification" CHECK (NOT "chat_installations"."enabled" OR "chat_installations"."verified_at" IS NOT NULL)
);

CREATE TABLE public."chat_usage" (
	"organization_id" integer NOT NULL,
	"installation_id" uuid NOT NULL,
	"capability" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"consumed" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "chat_usage_pk" PRIMARY KEY("organization_id","installation_id","capability","window_start")
);

CREATE TABLE public."chat_visitor_grants" (
	"organization_id" integer NOT NULL,
	"installation_id" uuid NOT NULL,
	"installation_revision" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"token_digest" text NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "chat_visitor_grants_organization_id_conversation_id_actor_id_pk" PRIMARY KEY("organization_id","conversation_id","actor_id")
);
ALTER TABLE public."chat_installations" ADD CONSTRAINT "chat_installations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE public."chat_usage" ADD CONSTRAINT "chat_usage_installation" FOREIGN KEY ("organization_id","installation_id") REFERENCES "public"."chat_installations"("organization_id","id") ON DELETE no action ON UPDATE no action;
ALTER TABLE public."chat_visitor_grants" ADD CONSTRAINT "chat_visitor_installation" FOREIGN KEY ("organization_id","installation_id") REFERENCES "public"."chat_installations"("organization_id","id") ON DELETE no action ON UPDATE no action;
CREATE UNIQUE INDEX "chat_tenant_origin" ON public."chat_installations" USING btree ("organization_id","origin");
CREATE UNIQUE INDEX "chat_visitor_token" ON public."chat_visitor_grants" USING btree ("token_digest");
ALTER TABLE public.chat_installations
  ADD CHECK (organization_id > 0 AND octet_length(origin) BETWEEN 1 AND 512 AND origin = btrim(origin)),
  ADD CHECK (isfinite(verified_at));
ALTER TABLE public.chat_usage
  ADD CHECK (capability IN ('input', 'inference', 'referral', 'email')),
  ADD CHECK (isfinite(window_start) AND consumed >= 0);
ALTER TABLE public.chat_visitor_grants
  ADD CHECK (token_digest ~ '^[0-9a-f]{64}$'),
  ADD CHECK (isfinite(issued_at) AND isfinite(expires_at) AND expires_at > issued_at),
  ADD CHECK (isfinite(revoked_at) AND revoked_at >= issued_at);
GRANT SELECT, INSERT, UPDATE ON public.chat_installations, public.chat_usage, public.chat_visitor_grants TO dcart_app;
