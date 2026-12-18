ALTER TABLE public.organization_speech_settings
  ADD COLUMN outgoing boolean NOT NULL DEFAULT false,
  ADD COLUMN default_audio boolean NOT NULL DEFAULT false,
  ADD COLUMN language text NOT NULL DEFAULT 'en' CHECK (language = 'en'),
  ADD COLUMN voice text NOT NULL DEFAULT 'british-1' CHECK (voice IN ('british-1','british-2')),
  ADD CONSTRAINT speech_output_enabled CHECK (outgoing OR NOT default_audio);
