-- Drop triggers tied to legacy tables
DROP TRIGGER IF EXISTS update_appointments_updated_at ON appointments;
DROP TRIGGER IF EXISTS appointments_catalog_item_service_chk ON appointments;
DROP TRIGGER IF EXISTS appointments_sync_datetime_trg ON appointments;

DROP TRIGGER IF EXISTS update_service_bookings_updated_at ON service_bookings;
DROP TRIGGER IF EXISTS service_bookings_catalog_item_service_chk ON service_bookings;

DROP TRIGGER IF EXISTS update_room_reservations_updated_at ON room_reservations;
DROP TRIGGER IF EXISTS room_reservations_catalog_item_room_type_chk ON room_reservations;

-- Drop legacy tables
DROP TABLE IF EXISTS appointments CASCADE;
DROP TABLE IF EXISTS service_bookings CASCADE;
DROP TABLE IF EXISTS room_reservations CASCADE;

-- Drop supporting enums
DROP TYPE IF EXISTS service_booking_status;
DROP TYPE IF EXISTS reservation_status;

-- Drop unused trigger functions
DROP FUNCTION IF EXISTS sync_appointment_datetime();
DROP FUNCTION IF EXISTS enforce_service_catalog_item();
DROP FUNCTION IF EXISTS enforce_room_catalog_item();

