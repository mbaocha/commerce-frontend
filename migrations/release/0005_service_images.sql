ALTER TABLE public.catalog_items ADD COLUMN image_revision uuid;
CREATE TABLE public.service_images (
  id uuid PRIMARY KEY,
  organization_id integer NOT NULL REFERENCES public.organizations(id),
  service_id integer NOT NULL REFERENCES public.catalog_items(id),
  alt varchar(300) NOT NULL CHECK (length(trim(alt)) > 0),
  size integer NOT NULL CHECK (size BETWEEN 1 AND 5242880),
  content_type text NOT NULL CHECK (content_type = 'image/png'),
  status text NOT NULL CHECK (status IN ('pending','current','retired','deleted')),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX service_image_current ON public.service_images (organization_id, service_id) WHERE status = 'current';
GRANT SELECT, INSERT, UPDATE ON public.service_images TO dcart_app;

-- The application role cannot update members. Expose only the membership
-- row lock needed to serialize an authorized image change with revocation.
CREATE FUNCTION public.lock_service_image_member(target_org integer, operator_id text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM id FROM public.organization_members
    WHERE organization_id = target_org AND clerk_user_id = operator_id FOR SHARE;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public.lock_service_image_member(integer, text) FROM PUBLIC;
ALTER FUNCTION public.lock_service_image_member(integer, text) OWNER TO dcart_publication_owner;
GRANT EXECUTE ON FUNCTION public.lock_service_image_member(integer, text) TO dcart_app;
