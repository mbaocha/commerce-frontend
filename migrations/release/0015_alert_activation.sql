ALTER TABLE public."chat_operator_access" ADD COLUMN "alert_activated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE public."chat_operator_access" ADD COLUMN "alert_observed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE public."chat_visitor_grants" ADD COLUMN "alert_activated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE public."chat_visitor_grants" ADD COLUMN "alert_observed_at" timestamp with time zone;
-- A generation is not usable until observed by a separate committed reader.
CREATE FUNCTION public.chat_alert_activation() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
DECLARE
  enabled boolean;
  changed boolean;
BEGIN
  IF TG_TABLE_NAME = 'chat_operator_access' THEN
    enabled := NEW.email_alert_grant = NEW.revision AND (NEW.reply OR NEW.triage);
    changed := TG_OP = 'INSERT' OR (NEW.revision,NEW.alert_revision,NEW.membership_id,NEW.user_id,NEW.organization_id)
      IS DISTINCT FROM (OLD.revision,OLD.alert_revision,OLD.membership_id,OLD.user_id,OLD.organization_id);
  ELSE
    enabled := NEW.email_alerts AND NEW.revoked_at IS NULL AND NEW.binding_digest = NEW.token_digest;
    changed := TG_OP = 'INSERT' OR (NEW.binding_revision,NEW.mailbox_id,NEW.token_digest,NEW.installation_revision,NEW.actor_id,NEW.conversation_id,NEW.organization_id,NEW.installation_id)
      IS DISTINCT FROM (OLD.binding_revision,OLD.mailbox_id,OLD.token_digest,OLD.installation_revision,OLD.actor_id,OLD.conversation_id,OLD.organization_id,OLD.installation_id);
  END IF;
  IF enabled IS NOT TRUE THEN
    NEW.alert_activated_at := NULL;
    NEW.alert_observed_at := NULL;
  ELSIF changed OR OLD.alert_activated_at IS NULL THEN
    NEW.alert_activated_at := clock_timestamp();
    NEW.alert_observed_at := NULL;
  ELSE
    NEW.alert_activated_at := OLD.alert_activated_at;
    IF OLD.alert_observed_at IS NULL AND NEW.alert_observed_at IS NOT NULL AND OLD.xmin <> pg_current_xact_id()::xid THEN
      NEW.alert_observed_at := clock_timestamp();
    ELSE
      NEW.alert_observed_at := OLD.alert_observed_at;
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.chat_alert_activation() FROM PUBLIC;
CREATE TRIGGER chat_alert_activation BEFORE INSERT OR UPDATE ON public.chat_operator_access
FOR EACH ROW EXECUTE FUNCTION public.chat_alert_activation();
CREATE TRIGGER chat_alert_activation BEFORE INSERT OR UPDATE ON public.chat_visitor_grants
FOR EACH ROW EXECUTE FUNCTION public.chat_alert_activation();
UPDATE public.chat_operator_access SET alert_observed_at=NULL WHERE email_alert_grant=revision;
UPDATE public.chat_visitor_grants SET alert_observed_at=NULL WHERE email_alerts;
