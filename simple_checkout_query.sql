-- Simple query: Booking ID and Checkout Date
SELECT 
    b.id AS booking_id,
    b.ends_at AS checkout_date
FROM bookings b
ORDER BY b.ends_at DESC NULLS LAST;

-- With formatted date (easier to read)
SELECT 
    b.id AS booking_id,
    b.ends_at AS checkout_date,
    DATE(b.ends_at) AS checkout_day,
    TO_CHAR(b.ends_at, 'YYYY-MM-DD HH24:MI:SS') AS checkout_datetime
FROM bookings b
ORDER BY b.ends_at DESC NULLS LAST;

-- Checkouts for TODAY only (November 18, 2025)
SELECT 
    b.id AS booking_id,
    b.ends_at AS checkout_date,
    DATE(b.ends_at) AS checkout_day,
    TO_CHAR(b.ends_at, 'YYYY-MM-DD HH24:MI:SS') AS checkout_datetime,
    b.status,
    b.booking_type
FROM bookings b
WHERE DATE(b.ends_at) = CURRENT_DATE
ORDER BY b.ends_at DESC;

-- Checkouts for TODAY with status breakdown
SELECT 
    b.id AS booking_id,
    b.ends_at AS checkout_date,
    b.status,
    b.booking_type,
    c.name AS customer_name
FROM bookings b
LEFT JOIN customers c ON b.customer_id = c.id
WHERE DATE(b.ends_at) = '2025-11-18'
ORDER BY b.status, b.ends_at DESC;

-- Check what CURRENT_DATE is in your database
SELECT CURRENT_DATE AS today, CURRENT_TIMESTAMP AS now;

