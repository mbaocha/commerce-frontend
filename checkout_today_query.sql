-- Query to check all checkouts for today
-- This matches the logic used in the frontend filter

-- Basic query: Show all bookings checked out today
SELECT 
    b.id AS booking_id,
    b.booking_code,
    b.booking_type,
    b.status,
    b.ends_at AS checkout_date,
    b.starts_at AS checkin_date,
    c.name AS customer_name,
    c.email AS customer_email,
    c.phone AS customer_phone,
    ci.name AS room_or_service_name,
    b.total_amount,
    b.paid_amount,
    b.balance_due,
    b.updated_at AS checkout_timestamp,
    b.meta->>'checkOut'->>'timestamp' AS checkout_meta_timestamp
FROM bookings b
INNER JOIN customers c ON b.customer_id = c.id
INNER JOIN catalog_items ci ON b.catalog_item_id = ci.id
WHERE 
    -- Check-out date is today (same day)
    DATE(b.ends_at) = CURRENT_DATE
    -- Status is completed (checked out)
    AND b.status = 'completed'
    -- Only room bookings (for hotel checkouts)
    AND b.booking_type = 'room'
    -- Optional: Filter by organization (replace 1 with your organization_id)
    -- AND b.organization_id = 1
ORDER BY b.ends_at DESC;

-- Alternative query: More detailed with time range check (matches frontend logic exactly)
SELECT 
    b.id AS booking_id,
    b.booking_code,
    b.booking_type,
    b.status,
    b.ends_at AS checkout_date,
    b.starts_at AS checkin_date,
    DATE(b.ends_at) AS checkout_day,
    TO_CHAR(b.ends_at, 'YYYY-MM-DD HH24:MI:SS') AS checkout_datetime,
    c.name AS customer_name,
    c.email AS customer_email,
    c.phone AS customer_phone,
    ci.name AS room_or_service_name,
    b.total_amount,
    b.paid_amount,
    b.balance_due,
    b.updated_at AS checkout_timestamp,
    -- Extract checkout info from meta if available
    b.meta->'checkOut'->>'timestamp' AS checkout_meta_timestamp,
    b.meta->'checkOut'->>'balanceCollected' AS balance_collected,
    b.meta->'checkOut'->>'damageFees' AS damage_fees
FROM bookings b
INNER JOIN customers c ON b.customer_id = c.id
INNER JOIN catalog_items ci ON b.catalog_item_id = ci.id
WHERE 
    -- Check-out date is today (same day check)
    DATE(b.ends_at) = CURRENT_DATE
    -- Time is within today's range (not future)
    AND b.ends_at >= DATE_TRUNC('day', CURRENT_TIMESTAMP)
    AND b.ends_at < DATE_TRUNC('day', CURRENT_TIMESTAMP) + INTERVAL '1 day'
    -- Status is completed
    AND b.status = 'completed'
    -- Only room bookings
    AND b.booking_type = 'room'
    -- Optional: Filter by organization
    -- AND b.organization_id = 1
ORDER BY b.ends_at DESC;

-- Count query: Get total number of checkouts today
SELECT 
    COUNT(*) AS total_checkouts_today,
    COUNT(DISTINCT b.customer_id) AS unique_customers,
    SUM(b.total_amount) AS total_revenue,
    SUM(b.paid_amount) AS total_paid,
    SUM(b.balance_due) AS total_balance_due
FROM bookings b
WHERE 
    DATE(b.ends_at) = CURRENT_DATE
    AND b.ends_at >= DATE_TRUNC('day', CURRENT_TIMESTAMP)
    AND b.ends_at < DATE_TRUNC('day', CURRENT_TIMESTAMP) + INTERVAL '1 day'
    AND b.status = 'completed'
    AND b.booking_type = 'room';
    -- Optional: Filter by organization
    -- AND b.organization_id = 1

