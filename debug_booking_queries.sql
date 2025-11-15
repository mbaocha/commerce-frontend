-- Debug queries to investigate booking search issues
-- Run these queries in your local database to check if bookings exist and match correctly

-- 1. Find recent bookings (last 24 hours) with customer names
SELECT 
  b.id AS booking_id,
  b.organization_id,
  b.customer_id,
  b.booking_type,
  b.status,
  b.starts_at,
  b.ends_at,
  b.total_amount,
  b.created_at,
  c.name AS customer_name,
  c.email AS customer_email,
  c.phone AS customer_phone,
  ci.name AS catalog_item_name
FROM bookings b
JOIN customers c ON b.customer_id = c.id
LEFT JOIN catalog_items ci ON b.catalog_item_id = ci.id
WHERE b.created_at >= NOW() - INTERVAL '24 hours'
ORDER BY b.created_at DESC
LIMIT 20;

-- 2. Search for bookings by customer name (replace 'godswill' with your customer name)
SELECT 
  b.id AS booking_id,
  b.status,
  b.starts_at,
  b.ends_at,
  b.total_amount,
  c.name AS customer_name,
  LOWER(TRIM(c.name)) AS customer_name_normalized,
  c.email AS customer_email,
  c.phone AS customer_phone
FROM bookings b
JOIN customers c ON b.customer_id = c.id
WHERE LOWER(TRIM(c.name)) LIKE '%godswill%'
   OR LOWER(TRIM(c.name)) LIKE '%god%'
ORDER BY b.created_at DESC;

-- 3. Check all customers matching a search term
SELECT 
  id,
  name,
  LOWER(TRIM(name)) AS name_normalized,
  email,
  phone,
  created_at
FROM customers
WHERE LOWER(TRIM(name)) LIKE '%god%'
ORDER BY name;

-- 4. Find bookings with status 'upcoming' (what the dashboard shows)
SELECT 
  b.id AS booking_id,
  b.status,
  b.starts_at,
  b.ends_at,
  c.name AS customer_name,
  ci.name AS service_or_room_name
FROM bookings b
JOIN customers c ON b.customer_id = c.id
LEFT JOIN catalog_items ci ON b.catalog_item_id = ci.id
WHERE b.status IN ('pending', 'confirmed', 'checked_in')
  AND b.ends_at >= NOW()
ORDER BY b.starts_at ASC;

-- 5. Check if a specific booking exists and its details
-- Replace 123 with the actual booking ID you're looking for
SELECT 
  b.*,
  c.name AS customer_name,
  c.email AS customer_email,
  c.phone AS customer_phone,
  ci.name AS catalog_item_name
FROM bookings b
JOIN customers c ON b.customer_id = c.id
LEFT JOIN catalog_items ci ON b.catalog_item_id = ci.id
WHERE b.id = 123; -- Replace with your booking ID

-- 6. Compare customer names exactly (to check for whitespace/encoding issues)
SELECT 
  id,
  name,
  LENGTH(name) AS name_length,
  LENGTH(TRIM(name)) AS trimmed_length,
  name = TRIM(name) AS is_already_trimmed,
  encode(name::bytea, 'hex') AS name_hex
FROM customers
WHERE LOWER(TRIM(name)) LIKE '%god%';

-- 7. Check bookings created in the last hour (most recent)
SELECT 
  b.id,
  b.status,
  b.created_at,
  c.name AS customer_name,
  b.booking_type
FROM bookings b
JOIN customers c ON b.customer_id = c.id
WHERE b.created_at >= NOW() - INTERVAL '1 hour'
ORDER BY b.created_at DESC;

