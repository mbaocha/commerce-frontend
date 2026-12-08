-- Service catalogue mutations validate category-qualified names under the organization lock.
-- Remove the historical service-only index, which also rejects names in distinct categories.
DROP INDEX IF EXISTS public.uniq_active_service_name;
