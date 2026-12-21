CREATE TABLE public."customer_accounts" (
	"issuer" varchar(64) NOT NULL,
	"subject_digest" varchar(64) NOT NULL,
	"key_id" varchar(32) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_accounts_issuer_subject_digest_pk" PRIMARY KEY("issuer","subject_digest")
);
--> statement-breakpoint
CREATE TABLE public."customer_identity_bindings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" integer NOT NULL,
	"issuer" varchar(64) NOT NULL,
	"subject_digest" varchar(64),
	"key_id" varchar(32) NOT NULL,
	"state" varchar(16) DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" varchar(255),
	"revoked_reason" varchar(32),
	CONSTRAINT "customer_identity_state" CHECK (("customer_identity_bindings"."state" = 'active' AND "customer_identity_bindings"."revoked_at" IS NULL AND "customer_identity_bindings"."subject_digest" IS NOT NULL) OR ("customer_identity_bindings"."state" = 'revoked' AND "customer_identity_bindings"."revoked_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE public."chat_operator_access" ADD COLUMN "customer_identity" boolean DEFAULT false NOT NULL;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE public."customer_identity_bindings" ADD CONSTRAINT "customer_identity_bindings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES public."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX "customer_identity_active_subject" ON public."customer_identity_bindings" USING btree ("organization_id","issuer","subject_digest") WHERE "customer_identity_bindings"."state" = 'active';--> statement-breakpoint

-- Identity columns are immutable; revocation and retention erasure are the only permitted transitions (ADR-011 D05-A, D05-A.1).
CREATE FUNCTION public.customer_identity_binding_guard() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  IF (NEW.id,NEW.organization_id,NEW.issuer,NEW.key_id,NEW.created_at)
    IS DISTINCT FROM (OLD.id,OLD.organization_id,OLD.issuer,OLD.key_id,OLD.created_at) THEN
    RAISE EXCEPTION 'Customer identity binding is immutable';
  END IF;
  IF OLD.state = 'active' AND NEW.state = 'revoked' AND NEW.subject_digest IS NOT DISTINCT FROM OLD.subject_digest
    AND NEW.revoked_by IS NOT NULL AND NEW.revoked_reason IS NOT NULL THEN
    RETURN NEW;
  END IF;
  IF OLD.state = 'revoked' AND NEW.state = 'revoked' AND OLD.subject_digest IS NOT NULL AND NEW.subject_digest IS NULL
    AND OLD.revoked_at < clock_timestamp() - interval '30 days'
    AND (NEW.revoked_at,NEW.revoked_by,NEW.revoked_reason) IS NOT DISTINCT FROM (OLD.revoked_at,OLD.revoked_by,OLD.revoked_reason) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Customer identity binding transition denied';
END $$;
REVOKE ALL ON FUNCTION public.customer_identity_binding_guard() FROM PUBLIC;
CREATE TRIGGER customer_identity_binding_guard BEFORE UPDATE ON public.customer_identity_bindings
FOR EACH ROW EXECUTE FUNCTION public.customer_identity_binding_guard();

-- Account markers are never updated: re-keying deletes and inserts in one transaction.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.customer_identity_bindings TO dcart_app;
GRANT SELECT, INSERT, DELETE ON public.customer_accounts TO dcart_app;
