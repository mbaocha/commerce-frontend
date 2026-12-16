-- Remove service_aliases from availability_settings.config JSONB
-- This permanently removes tenant-defined service alias support
-- Language normalization now relies entirely on global synonyms

-- Remove service_aliases key from all existing availability_settings config
UPDATE availability_settings
SET config = config - 'service_aliases',
    updated_at = CURRENT_TIMESTAMP
WHERE config ? 'service_aliases';

