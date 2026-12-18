CREATE TABLE public.organization_speech_settings (
  organization_id integer PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  incoming boolean NOT NULL DEFAULT false,
  revision uuid NOT NULL DEFAULT gen_random_uuid()
);
GRANT SELECT, INSERT, UPDATE ON public.organization_speech_settings TO dcart_app;
