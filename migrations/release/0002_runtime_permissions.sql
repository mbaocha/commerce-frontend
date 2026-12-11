-- Replace the transitional bridge's blanket runtime grants.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM dcart_app;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM dcart_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC, dcart_app, dcart_publication_owner;
GRANT USAGE ON SCHEMA public TO dcart_app, dcart_publication_owner;

REVOKE ALL ON public.organization_entity_publications FROM PUBLIC;
REVOKE ALL ON FUNCTION public.lock_owner_entity_publication(integer, text, text, boolean),
  public.commit_owner_entity_publication(integer, text, text, uuid, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lock_owner_entity_publication(integer, text, text, boolean),
  public.commit_owner_entity_publication(integer, text, text, uuid, uuid, jsonb) TO dcart_app;
GRANT SELECT ON public.organizations, public.organization_members, public.catalog_items,
  public.staff, public.staff_services TO dcart_publication_owner;
GRANT UPDATE (id) ON public.organizations, public.organization_members, public.catalog_items,
  public.staff, public.staff_services TO dcart_publication_owner;

GRANT SELECT ON public.organization_entity_publications, public.dashboard_refund_records,
  public.staff_leave TO dcart_app;
GRANT INSERT ON public.audit_logs TO dcart_app;
GRANT SELECT, INSERT ON public.organization_members, public.webhook_events TO dcart_app;
GRANT SELECT, INSERT, UPDATE ON public.availability_settings, public.billing_subscriptions,
  public.bookings, public.customers, public.organizations, public.payment_options_settings,
  public.payments, public.service_refund_operations, public.subscription_cancellations,
  public.whatsapp_integrations TO dcart_app;
GRANT SELECT, INSERT, DELETE ON public.holidays, public.knowledge_chunks, public.staff_services TO dcart_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.cancellations, public.catalog_items,
  public.idempotency_records, public.knowledge_documents, public.staff TO dcart_app;

GRANT USAGE ON SEQUENCE public.audit_logs_id_seq, public.billing_subscriptions_id_seq,
  public.bookings_id_seq, public.cancellations_id_seq, public.catalog_items_id_seq,
  public.customers_id_seq, public.holidays_id_seq, public.idempotency_records_id_seq,
  public.knowledge_chunks_id_seq, public.knowledge_documents_id_seq,
  public.organization_members_id_seq, public.organizations_id_seq, public.payments_id_seq,
  public.service_refund_operations_id_seq, public.staff_id_seq, public.staff_services_id_seq,
  public.subscription_cancellations_id_seq, public.webhook_events_id_seq,
  public.whatsapp_integrations_id_seq TO dcart_app;
