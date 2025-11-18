-- Query to retrieve ALL bookings with their checkout dates
-- This shows all bookings regardless of status or date

-- Basic query: All bookings with checkout info
SELECT 
    b.id AS booking_id,
    b.booking_code,
    b.booking_type,
    b.status,
    b.starts_at AS checkin_date,
    b.ends_at AS checkout_date,
    DATE(b.starts_at) AS checkin_day,
    DATE(b.ends_at) AS checkout_day,
    TO_CHAR(b.starts_at, 'YYYY-MM-DD HH24:MI:SS') AS checkin_datetime,
    TO_CHAR(b.ends_at, 'YYYY-MM-DD HH24:MI:SS') AS checkout_datetime,
    c.id AS customer_id,
    c.name AS customer_name,
    c.email AS customer_email,
    c.phone AS customer_phone,
    ci.id AS catalog_item_id,
    ci.name AS room_or_service_name,
    b.total_amount,
    b.paid_amount,
    b.balance_due,
    b.created_at,
    b.updated_at,
    b.created_by,
    b.updated_by,
    -- Checkout metadata
    b.meta->'checkOut'->>'timestamp' AS checkout_meta_timestamp,
    b.meta->'checkOut'->>'balanceCollected' AS balance_collected,
    b.meta->'checkOut'->>'damageFees' AS damage_fees,
    b.meta->'checkOut'->>'damageDescription' AS damage_description,
    b.meta->'checkOut'->>'finalNotes' AS final_notes,
    -- Check-in metadata
    b.meta->'checkIn'->>'timestamp' AS checkin_meta_timestamp,
    b.meta->'checkIn'->>'adults' AS adults,
    b.meta->'checkIn'->>'children' AS children,
    -- Organization info
    o.id AS organization_id,
    o.business_name AS organization_name
FROM bookings b
INNER JOIN customers c ON b.customer_id = c.id
INNER JOIN catalog_items ci ON b.catalog_item_id = ci.id
INNER JOIN organizations o ON b.organization_id = o.id
ORDER BY b.ends_at DESC NULLS LAST, b.created_at DESC;

-- Filtered query: Only room bookings with checkout dates
SELECT 
    b.id AS booking_id,
    b.booking_code,
    b.status,
    b.starts_at AS checkin_date,
    b.ends_at AS checkout_date,
    DATE(b.ends_at) AS checkout_day,
    TO_CHAR(b.ends_at, 'YYYY-MM-DD HH24:MI:SS') AS checkout_datetime,
    c.name AS customer_name,
    c.email AS customer_email,
    c.phone AS customer_phone,
    ci.name AS room_name,
    b.total_amount,
    b.paid_amount,
    b.balance_due,
    CASE 
        WHEN b.ends_at IS NULL THEN 'No checkout date'
        WHEN DATE(b.ends_at) = CURRENT_DATE THEN 'Today'
        WHEN DATE(b.ends_at) < CURRENT_DATE THEN 'Past'
        WHEN DATE(b.ends_at) > CURRENT_DATE THEN 'Future'
    END AS checkout_status,
    b.updated_at AS last_updated
FROM bookings b
INNER JOIN customers c ON b.customer_id = c.id
INNER JOIN catalog_items ci ON b.catalog_item_id = ci.id
WHERE b.booking_type = 'room'
ORDER BY b.ends_at DESC NULLS LAST;

-- Summary query: Count bookings by checkout date
SELECT 
    DATE(b.ends_at) AS checkout_date,
    COUNT(*) AS total_bookings,
    COUNT(DISTINCT b.customer_id) AS unique_customers,
    SUM(b.total_amount) AS total_revenue,
    SUM(b.paid_amount) AS total_paid,
    SUM(b.balance_due) AS total_balance_due,
    COUNT(CASE WHEN b.status = 'completed' THEN 1 END) AS completed_count,
    COUNT(CASE WHEN b.status = 'checked_in' THEN 1 END) AS checked_in_count,
    COUNT(CASE WHEN b.status = 'upcoming' THEN 1 END) AS upcoming_count
FROM bookings b
WHERE b.booking_type = 'room'
    AND b.ends_at IS NOT NULL
GROUP BY DATE(b.ends_at)
ORDER BY checkout_date DESC;

-- Query to find bookings WITHOUT checkout dates (ends_at is null or missing)
SELECT 
    b.id AS booking_id,
    b.booking_code,
    b.status,
    b.starts_at AS checkin_date,
    b.ends_at AS checkout_date,
    c.name AS customer_name,
    ci.name AS room_name,
    b.created_at,
    b.updated_at,
    CASE 
        WHEN b.ends_at IS NULL THEN 'Missing checkout date'
        ELSE 'Has checkout date'
    END AS checkout_status
FROM bookings b
INNER JOIN customers c ON b.customer_id = c.id
INNER JOIN catalog_items ci ON b.catalog_item_id = ci.id
WHERE b.booking_type = 'room'
    AND (b.ends_at IS NULL OR b.status != 'completed')
ORDER BY b.created_at DESC;

