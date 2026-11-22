# Booking Search Endpoint - Detailed Explanation

## Overview

The `/api/internal/organizations/[organizationId]/bookings/search` endpoint is a **universal booking search endpoint** that searches across **both service bookings and reservation (room) bookings** in a single unified interface. It uses the same endpoint and query parameters for both types - the only difference is an optional `booking_type` filter parameter.

## Endpoint Details

**URL:** `/api/internal/organizations/[organizationId]/bookings/search`
**Method:** `GET`
**Access:** Public (internal API)

## Is It Used for Both Reservation and Service Bookings?

**Yes!** The endpoint searches both types of bookings:

- **Service Bookings** (`booking_type='service'`): Exact-time appointments (e.g., massages, haircuts, consultations)
- **Reservation Bookings** (`booking_type='reservation'`): Lodging/hotel bookings with check-in/check-out dates

Both booking types are stored in the **same `bookings` table** in the database, distinguished by the `booking_type` field.

## Are the Calls Different for Both?

**No, the calls are identical.** You use the same endpoint with the same query parameters. The only difference is:

- **To search both types:** Omit the `booking_type` parameter (or don't filter by it)
- **To search only services:** Add `?booking_type=service`
- **To search only reservations:** Add `?booking_type=room`

### Example Calls

```bash
# Search ALL bookings (both service and reservation)
GET /api/internal/organizations/1/bookings/search?customer_phone=+1234567890

# Search ONLY service bookings
GET /api/internal/organizations/1/bookings/search?customer_phone=+1234567890&booking_type=service

# Search ONLY reservation bookings
GET /api/internal/organizations/1/bookings/search?customer_phone=+1234567890&booking_type=room
```

## Database Schema

Both booking types share the same table structure:

```sql
bookings (
  id,
  organization_id,
  customer_id,
  catalog_item_id,
  booking_type,        -- 'service' or 'room'
  status,              -- 'pending', 'confirmed', 'completed', 'cancelled', etc.
  starts_at,           -- Start time (for services) or check-in (for reservations)
  ends_at,             -- End time (for services) or check-out (for reservations)
  staff_id,            -- Required for service bookings, NULL for reservations
  room_id,             -- Required for reservation bookings, NULL for services
  total_amount,
  paid_amount,
  balance_due,
  ...
)
```

**Database Constraints:**
- Service bookings (`booking_type='service'`): **MUST** have `staff_id`, **MUST NOT** have `room_id`
- Reservation bookings (`booking_type='reservation'`): **MUST** have `room_id`, **MUST NOT** have `staff_id`
- Both use `starts_at` and `ends_at` for time ranges (exact times for services, check-in/check-out for reservations)

## Detailed Business Rules

### 1. Customer Search Rules

**Priority Order:**
1. If `customer_id` is provided → Direct lookup by customer ID
2. Else if `customer_phone` or `customer_email` is provided → Lookup customer by contact info
3. If customer not found by phone/email → **Returns empty results** (doesn't error)

**Important:** All customer filters are optional. If none provided, searches all bookings for the organization.

```typescript
// Customer not found scenario
if (customer_phone || customer_email) {
  const customer = await getCustomerByContact(...);
  if (!customer) {
    return { bookings: [], total: 0, has_more: false }; // Empty, not error
  }
}
```

### 2. Date Filter Rules

The endpoint supports three date filtering modes:

#### A. Single Date Search (`date` parameter)
- Format: `YYYY-MM-DD` (e.g., `2024-01-15`)
- **Business Rule:** Finds bookings that **overlap** with the specified date
- Logic: `starts_at <= end_of_day AND ends_at >= start_of_day`
- Useful for: "What bookings do I have today?"

```typescript
// Example: date=2024-01-15
// Finds bookings where:
// - starts_at <= 2024-01-15 23:59:59
// - ends_at >= 2024-01-15 00:00:00
```

#### B. Date Range Search (`date_from` and `date_to`)
- Format: ISO datetime or `YYYY-MM-DD`
- **Business Rule:** Filters by `starts_at` field (not `ends_at`)
- If only date (no time): Automatically sets to start/end of day
  - `date_from`: Sets to `00:00:00` if just date
  - `date_to`: Sets to `23:59:59` if just date
- Logic: `starts_at >= date_from AND starts_at <= date_to`

```typescript
// date_from=2024-01-01 → becomes 2024-01-01 00:00:00
// date_to=2024-01-31 → becomes 2024-01-31 23:59:59
// Filters: starts_at >= 2024-01-01 00:00:00 AND starts_at <= 2024-01-31 23:59:59
```

**Important:** The `date` parameter takes precedence. If `date` is provided, `date_from` and `date_to` are ignored.

### 3. Status Filter Rules

Three ways to filter by status:

1. **`upcoming_only=true`**: Quick filter for status='upcoming'
2. **`status=<value>`**: Single status filter
   - Valid values: `'upcoming'`, `'completed'`, `'cancelled'`, `'no-show'`, `'pending'`, `'confirmed'`
3. **`status_in=<comma-separated>`**: Multiple statuses
   - Example: `status_in=upcoming,confirmed`
   - Parsed and trimmed: splits by comma, trims whitespace, filters empty strings

**Priority:** `upcoming_only` > `status` > `status_in`

```typescript
if (upcoming_only) {
  // Use upcoming_only
} else if (status) {
  // Use single status
} else if (status_in) {
  // Use multiple statuses
}
```

### 4. Booking Type Filter

- **Parameter:** `booking_type`
- **Values:** `'service'` or `'room'`
- **Default:** If omitted, searches both types
- **Business Rule:** Simple equality filter on `booking_type` column

### 5. Balance Due Filter

- **Parameter:** `has_balance_due=true`
- **Business Rule:** Only returns bookings where `balance_due > 0`
- **SQL:** `(balance_due)::numeric > 0`
- Useful for: Finding unpaid or partially paid bookings

### 6. Pagination Rules

- **`limit`**: Number of results per page
  - Default: `20`
  - Min: `1`
  - Max: `100`
- **`offset`**: Pagination offset
  - Default: `0`
  - Min: `0`

**Implementation Detail:** Fetches `limit + 1` records to determine `has_more`:
```typescript
.limit(input.limit + 1) // Fetch one extra
const hasMore = bookings.length > input.limit;
const actualBookings = hasMore ? bookings.slice(0, input.limit) : bookings;
```

### 7. Sorting Rules

- **`sort_by`**: Field to sort by
  - Options: `'starts_at'` (default), `'created_at'`, `'booking_code'`
- **`sort_order`**: Sort direction
  - Options: `'asc'`, `'desc'` (default: `'desc'`)

**Default:** Sorts by `starts_at DESC` (most recent bookings first)

### 8. Response Format Rules

The response format is **identical for both service and reservation bookings**, with conditional fields:

```typescript
{
  id: number,
  booking_code: string,
  booking_type: 'service' | 'room',
  status: string,
  starts_at: Date,        // Service: appointment time | Reservation: check-in
  ends_at: Date,         // Service: end time | Reservation: check-out
  service_name: string | null,      // Populated ONLY if booking_type='service'
  room_type_name: string | null,    // Populated ONLY if booking_type='reservation'
  staff_name: string | null,        // Populated ONLY if booking_type='service'
  total_amount: string,
  paid_amount: string,
  balance_due: string,
  currency: string | null,
  customer: { id, name, phone, email },
  created_at: Date
}
```

**Field Population Logic:**
```typescript
service_name: booking.itemType === 'service' ? booking.itemName : null,
room_type_name: booking.itemType === 'reservation' ? booking.itemName : null,
staff_name: booking.staffName,  // Left join, null for reservations
```

### 9. Payment Aggregation Rules

The endpoint aggregates payment data from the `payments` table:

- **`paid_amount`**: Sum of all payments for the booking
- **`currency`**: Currency from payments (or from catalog item config)
- **Calculation:** `COALESCE(SUM(payments.amount), booking.paid_amount, '0')`

**Important:** Payment totals are calculated separately via a grouped query, then merged into results.

### 10. Query Execution Flow

1. **Build WHERE conditions** based on filters
2. **Get total count** (for pagination metadata)
3. **Execute main query** with joins:
   - `INNER JOIN customers` (required)
   - `INNER JOIN catalog_items` (required)
   - `LEFT JOIN staff` (optional, null for reservations)
4. **Aggregate payments** separately for all booking IDs
5. **Format results** with conditional field population
6. **Return** with pagination metadata

## Use Case Examples

### Example 1: "Do I have anything booked today?"
```bash
GET /api/internal/organizations/1/bookings/search?date=2024-01-15&customer_phone=+1234567890
```
- Searches both service and reservation bookings
- Finds bookings that overlap with today's date

### Example 2: "List all my upcoming service appointments"
```bash
GET /api/internal/organizations/1/bookings/search?customer_phone=+1234567890&booking_type=service&upcoming_only=true
```
- Only service bookings
- Only upcoming status

### Example 3: "Find all unpaid reservations"
```bash
GET /api/internal/organizations/1/bookings/search?booking_type=room&has_balance_due=true
```
- Only reservation bookings
- Only those with outstanding balance

### Example 4: "Calendar view for today"
```bash
GET /api/internal/organizations/1/bookings/search?date=2024-01-15
```
- All bookings (both types) for the organization
- Overlapping with the specified date

### Example 5: "Next upcoming booking"
```bash
GET /api/internal/organizations/1/bookings/search?customer_phone=+1234567890&upcoming_only=true&limit=1&sort_by=starts_at&sort_order=asc
```
- Earliest upcoming booking
- Sorted ascending by start time

## Key Differences: Service vs Reservation

While the endpoint treats both types identically, here are the key differences in the data:

| Aspect | Service Booking | Reservation Booking |
|--------|----------------|-------------------|
| `booking_type` | `'service'` | `'room'` |
| `staff_id` | **Required** | NULL |
| `room_id` | NULL | **Required** |
| `starts_at` | Exact appointment time | Check-in date/time |
| `ends_at` | Exact end time | Check-out date/time |
| `service_name` | Populated | NULL |
| `room_type_name` | NULL | Populated |
| `staff_name` | Populated (if staff exists) | NULL |
| Time Range | Usually 30min-2hrs | Usually 1+ days |

## Performance Considerations

1. **Indexes:** The database has indexes on:
   - `organization_id`
   - `booking_type`
   - `status`
   - `starts_at`, `ends_at`
   - `(starts_at, ends_at)` composite
   - GIST index on time range for overlap queries

2. **Query Optimization:**
   - Uses `INNER JOIN` for required relationships
   - Uses `LEFT JOIN` for optional relationships (staff)
   - Payment aggregation is done separately to avoid complex joins

3. **Pagination:** Always fetches `limit + 1` to determine `has_more` without an extra count query

## Error Handling

- **Invalid parameters:** Returns 422 with validation errors
- **Customer not found:** Returns empty results (not an error)
- **Database errors:** Returns 422 with error message
- **Missing organization:** Handled by route parameter validation

## Summary

The booking search endpoint is a **unified, flexible search interface** that:
- ✅ Searches **both** service and reservation bookings
- ✅ Uses the **same endpoint and parameters** for both types
- ✅ Differentiates types via optional `booking_type` filter
- ✅ Handles date ranges, status filters, customer lookup, and pagination
- ✅ Returns consistent response format with conditional field population
- ✅ Optimized with proper indexes and query structure

The main difference is not in how you call it, but in what data is populated in the response based on the `booking_type` field.
