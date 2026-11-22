# Availability Endpoints - Detailed Explanation

This document provides a comprehensive explanation of how the service and reservation availability endpoints work, including their business rules, validation logic, and internal algorithms.

---

## Table of Contents

1. [Service Availability Endpoint](#service-availability-endpoint)
2. [Reservation Availability Endpoint](#reservation-availability-endpoint)
3. [Common Business Rules](#common-business-rules)
4. [Comparison Summary](#comparison-summary)

---

## Service Availability Endpoint

### Endpoint Details

**URL:** `/api/internal/availability/services`
**Method:** `GET`
**Access:** Public (internal API)

### Query Parameters

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `organization_id` | number | ✅ Yes | Organization ID |
| `service_id` | number | ✅ Yes | Service catalog item ID to check availability for |
| `date` | string | ✅ Yes | Date in `YYYY-MM-DD` format (e.g., `2024-01-15`) |
| `format` | string | ❌ No | If set to `whatsapp`, returns WhatsApp-formatted response |

### Response Format

**Success Response (200):**
```json
{
  "service": {
    "id": 17,
    "name": "Deep Tissue Massage",
    "duration_minutes": 60,
    "price": 120.00,
    "currency": "USD"
  },
  "date": "2024-01-15",
  "available_slots": [
    {
      "start_time": "2024-01-15T10:00:00.000Z",
      "end_time": "2024-01-15T11:00:00.000Z",
      "staff": {
        "id": 5,
        "name": "Sarah Johnson"
      }
    },
    {
      "start_time": "2024-01-15T11:00:00.000Z",
      "end_time": "2024-01-15T12:00:00.000Z",
      "staff": {
        "id": 5,
        "name": "Sarah Johnson"
      }
    }
  ]
}
```

**Error Response (422):**
```json
{
  "error": "Service not found or inactive."
}
```

### How It Works

The service availability endpoint calculates available time slots for a specific service on a given date by:

1. **Validating the service exists and is active**
2. **Checking business hours and availability rules**
3. **Finding staff members assigned to the service**
4. **Calculating available slots per staff member**
5. **Filtering out conflicts (bookings, breaks, leave)**

### Detailed Business Rules

#### 1. Service Validation

- ✅ Service must exist in `catalog_items` table
- ✅ Service must belong to the specified organization
- ✅ Service `type` must be `'service'`
- ✅ Service `is_active` must be `true`
- ❌ **Violation:** Returns `"Service not found or inactive."` if any check fails

#### 2. Service Duration Configuration

The service duration is extracted from the service's `config` JSONB field, checking multiple possible keys (in order):

```typescript
duration = config.durationMinutes
?? config.duration_minutes
?? config.duration
?? config.defaultDuration
?? 60; // Default: 60 minutes
```

**Slot Step Duration:**
- If `slotDuration` or `slot_duration` is configured, slots are generated at that interval
- Otherwise, slots are generated at the service duration interval
- Example: 60-minute service with 30-minute slot step = slots every 30 minutes

#### 3. Availability Settings Validation

- ✅ Organization must have `availability_settings` configured
- ❌ **Violation:** Returns `"Availability settings not configured for this organization."` if missing

#### 4. Business Hours Check

- ✅ Business must be open on the selected date (checks day of week)
- ✅ Business hours are retrieved from `availability_settings.config.business_hours`
- ❌ **Violation:** Returns `"Business is closed on the selected date."` if closed

#### 5. Blackout Dates Check

- ✅ Checks if the selected date falls within any blackout date ranges
- Blackout dates are stored in `availability_settings.config.hotel_settings.blackoutDates`
- ❌ **Violation:** Returns `"Selected date falls within blackout dates."` if blocked

#### 6. Holiday Check

- ✅ Checks if the selected date is marked as a holiday in the `holidays` table
- ❌ **Violation:** Returns `"Selected date is marked as a holiday."` if holiday

#### 7. Staff Assignment

**Staff Selection Logic:**
- Only staff members who are:
  - ✅ Assigned to the service via `staff_services` junction table
  - ✅ Have `is_available = true`
  - ✅ Belong to the organization
- If no staff found: Returns empty slots with message `"No available staff for this service."`

#### 8. Staff Leave Check

- ✅ Checks `staff_leave` table for staff on leave on the selected date
- Staff on leave are excluded from slot generation
- Leave is checked if: `leave.start_date <= selected_date <= leave.end_date`

#### 9. Existing Bookings Conflict

**Active Booking Statuses:**
- Only bookings with status `'pending'` or `'confirmed'` are considered conflicts
- Bookings with status `'completed'`, `'cancelled'`, etc. do NOT block availability

**Conflict Detection:**
- Queries all service bookings for the selected date
- Filters by:
  - Organization ID
  - Booking type = `'service'`
  - Staff ID matches assigned staff
  - Status in `['pending', 'confirmed']`
  - Time overlap: `starts_at < day_end AND ends_at > day_start`

#### 10. Slot Generation Algorithm

For each available staff member:

1. **Calculate Time Window:**
   - `window_start = max(business_start, staff_work_start)`
   - `window_end = min(business_end, staff_work_end)`
   - If `window_start >= window_end`, skip this staff member

2. **Build Break Ranges:**
   - Extract staff break times from `break_start_time` and `break_end_time`
   - Convert to date ranges for the selected date

3. **Generate Slots:**
   - Start cursor at `window_start`
   - For each slot:
     - `slot_start = cursor`
     - `slot_end = slot_start + service_duration`
     - If `slot_end > window_end`, stop

4. **Filter Slots:**
   - ❌ Skip if slot overlaps with break time
   - ❌ Skip if slot overlaps with existing booking
   - ❌ Skip if slot violates earliest booking rule (see below)
   - ❌ Skip if slot violates latest booking rule (see below)
   - ✅ Otherwise, add to available slots

5. **Advance Cursor:**
   - Move cursor forward by `slot_step_minutes`
   - Repeat until `slot_end > window_end`

#### 11. Booking Time Window Rules

**Earliest Booking:**
- Configured in `availability_settings.config.booking_rules.earliestBookingHours`
- If set, slots must be at least N hours in the future
- Example: `earliestBookingHours: 2` means bookings must be made at least 2 hours ahead
- Slots within the window are excluded

**Latest Booking:**
- Configured in `availability_settings.config.booking_rules.latestBookingHours`
- If set and > 0, slots must be within N hours in the future
- Example: `latestBookingHours: 168` means bookings can only be made up to 7 days (168 hours) ahead
- Slots beyond the window are excluded

#### 12. Response Sorting

- All available slots are sorted by `start_time` in ascending order (earliest first)

### Example Request

```bash
GET /api/internal/availability/services?organization_id=1&service_id=17&date=2024-01-15
```

### Example Response

```json
{
  "service": {
    "id": 17,
    "name": "Deep Tissue Massage",
    "duration_minutes": 60,
    "price": 120.00,
    "currency": "USD"
  },
  "date": "2024-01-15",
  "available_slots": [
    {
      "start_time": "2024-01-15T10:00:00.000Z",
      "end_time": "2024-01-15T11:00:00.000Z",
      "staff": {
        "id": 5,
        "name": "Sarah Johnson"
      }
    },
    {
      "start_time": "2024-01-15T14:00:00.000Z",
      "end_time": "2024-01-15T15:00:00.000Z",
      "staff": {
        "id": 5,
        "name": "Sarah Johnson"
      }
    }
  ]
}
```

### WhatsApp Formatting

If `format=whatsapp` is included in the query string, the response includes additional formatted fields:

```json
{
  "service": { ... },
  "date": "2024-01-15",
  "available_slots": [ ... ],
  "formatted": "Available slots for Deep Tissue Massage on January 15, 2024:\n\n10:00 AM - 11:00 AM with Sarah Johnson\n2:00 PM - 3:00 PM with Sarah Johnson",
  "formatted_slots": [
    {
      "formatted": "10:00 AM - 11:00 AM with Sarah Johnson",
      "start_time": "2024-01-15T10:00:00.000Z",
      ...
    }
  ]
}
```

---

## Reservation Availability Endpoint

### Endpoint Details

**URL:** `/api/internal/availability/reservation`
**Method:** `GET`
**Access:** Public (internal API)

### Query Parameters

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `organization_id` | number | ✅ Yes | Organization ID |
| `check_in` | string | ✅ Yes | Check-in date/time as ISO-8601 timestamp (e.g., `2024-01-15T14:00:00Z`) |
| `check_out` | string | ✅ Yes | Check-out date/time as ISO-8601 timestamp (e.g., `2024-01-17T11:00:00Z`) |
| `guests` | number | ❌ No | Number of guests (default: 1) |

**Validation:**
- `check_in` must be before `check_out`
- Both must be valid ISO-8601 timestamps with timezone

### Response Format

**Success Response (200):**
```json
{
  "rooms": [
    {
      "id": 6,
      "name": "Deluxe Suite",
      "price_per_night": 250.00,
      "currency": "USD",
      "max_occupancy": 4,
      "extras": [
        {
          "id": 10,
          "name": "Breakfast",
          "price": 25.00,
          "charge_type": "per_night"
        }
      ],
      "images": [
        "https://example.com/room1.jpg"
      ],
      "config": { ... }
    }
  ]
}
```

**Error Response (422):**
```json
{
  "error": "Bookings must be made at least 24 hours in advance."
}
```

**Blocked Response (200 with empty rooms):**
```json
{
  "rooms": [],
  "message": "Requested dates fall within blackout dates."
}
```

### How It Works

The reservation availability endpoint finds available room types for a check-in/check-out date range by:

1. **Validating availability rules** (booking windows, blackouts, holidays)
2. **Finding active room types** (canonical_key = 'room')
3. **Checking existing bookings** for date range conflicts
4. **Filtering by guest capacity**
5. **Attaching available extras** to each room

### Detailed Business Rules

#### 1. Booking Time Window Validation

**Earliest Booking:**
- Configured in `availability_settings.config.booking_rules.earliestBookingHours`
- If set, check-in must be at least N hours in the future
- ❌ **Violation:** Returns `"Bookings must be made at least {N} hours in advance."`

**Latest Booking:**
- Configured in `availability_settings.config.booking_rules.latestBookingHours`
- If set and > 0, check-in must be within N hours in the future
- ❌ **Violation:** Returns `"Bookings can only be made up to {N} hours ahead."`

#### 2. Blackout Dates Check

- ✅ Checks if the requested date range overlaps with any blackout date ranges
- Blackout dates are stored in `availability_settings.config.hotel_settings.blackoutDates`
- Uses PostgreSQL range overlap: `tstzrange(check_in, check_out) && tstzrange(blackout_start, blackout_end)`
- ❌ **Blocked:** Returns empty rooms with message `"Requested dates fall within blackout dates."`

#### 3. Holiday Check

- ✅ Checks if any date in the check-in to check-out range is marked as a holiday
- Queries `holidays` table for dates between `check_in` (inclusive) and `check_out` (exclusive)
- ❌ **Blocked:** Returns empty rooms with message `"Requested dates fall within organization holidays."`

#### 4. Room Type Selection

**Room Selection Criteria:**
- ✅ `type = 'reservation'` (catalog item type)
- ✅ `canonical_key = 'room'` (must be a room, not an extra)
- ✅ `is_active = true`
- ✅ Belongs to the organization

**Note:** Extras (`canonical_key = 'extra'`) are NOT returned as available rooms. They are attached to rooms as optional add-ons.

#### 5. Existing Bookings Conflict Detection

**Active Booking Statuses:**
- Only bookings with status `'pending'`, `'confirmed'`, or `'checked_in'` block availability
- Bookings with status `'completed'`, `'cancelled'`, `'checked_out'` do NOT block availability

**Conflict Detection:**
- Uses PostgreSQL range overlap operator: `&&`
- Query: `tstzrange(starts_at, ends_at, '[)') && tstzrange(check_in, check_out, '[)')`
- The `'[)'` notation means: inclusive start, exclusive end
- This correctly handles check-out on the same day as another check-in

**Example:**
- Existing booking: `2024-01-15 14:00` to `2024-01-17 11:00`
- New request: `2024-01-17 11:00` to `2024-01-19 11:00`
- ✅ **Available** (no overlap, check-out equals check-in)

#### 6. Guest Capacity Filtering

- ✅ Each room has a `max_occupancy` or `maxGuests` in its config
- ✅ If `max_occupancy` is set, the room is filtered out if `requested_guests > max_occupancy`
- Rooms without a max occupancy setting allow any number of guests

#### 7. Extras Attachment

**Extra Selection:**
- Finds all active extras (`canonical_key = 'extra'`, `type = 'reservation'`, `is_active = true`)
- For each room, attaches extras that:
  - Have `applies_to_all = true`, OR
  - Have the room ID in `applicable_rooms` array

**Extra Properties:**
- `id`: Extra catalog item ID
- `name`: Extra name
- `price`: Price from config
- `charge_type`: `'per_night'`, `'one_time'`, etc. (from config)

#### 8. Room Configuration

Each room's config JSONB can contain:
- `pricePerNight` or `price_per_night`: Price per night
- `currency`: Currency code
- `maxGuests` or `max_occupancy`: Maximum guest capacity
- `images`: Array of image URLs

### Example Request

```bash
GET /api/internal/availability/reservation?organization_id=1&check_in=2024-01-15T14:00:00Z&check_out=2024-01-17T11:00:00Z&guests=2
```

### Example Response

```json
{
  "rooms": [
    {
      "id": 6,
      "name": "Deluxe Suite",
      "price_per_night": 250.00,
      "currency": "USD",
      "max_occupancy": 4,
      "extras": [
        {
          "id": 10,
          "name": "Breakfast",
          "price": 25.00,
          "charge_type": "per_night"
        },
        {
          "id": 11,
          "name": "Airport Transfer",
          "price": 50.00,
          "charge_type": "one_time"
        }
      ],
      "images": [
        "https://example.com/deluxe-suite-1.jpg",
        "https://example.com/deluxe-suite-2.jpg"
      ],
      "config": {
        "pricePerNight": 250,
        "currency": "USD",
        "maxGuests": 4,
        "images": ["..."]
      }
    },
    {
      "id": 7,
      "name": "Standard Room",
      "price_per_night": 150.00,
      "currency": "USD",
      "max_occupancy": 2,
      "extras": [
        {
          "id": 10,
          "name": "Breakfast",
          "price": 25.00,
          "charge_type": "per_night"
        }
      ],
      "images": [],
      "config": { ... }
    }
  ]
}
```

### Important Notes

1. **Extras are NOT rooms:** Extras (`canonical_key = 'extra'`) never appear in the `rooms` array. They are only attached as optional add-ons to room results.

2. **Date Range Overlap:** The system uses PostgreSQL's range overlap operator, which correctly handles edge cases like same-day check-out/check-in.

3. **No Staff Assignment:** Unlike services, rooms don't require staff assignment. Availability is purely based on inventory and date conflicts.

4. **Guest Capacity:** If a room's `max_occupancy` is less than the requested number of guests, it is filtered out.

---

## Common Business Rules

### Availability Settings

Both endpoints rely on `availability_settings` table configuration:

```json
{
  "business_hours": [
    {
      "dayOfWeek": 1, // Monday (0=Sunday, 6=Saturday)
      "isOpen": true,
      "startTime": "09:00",
      "endTime": "17:00"
    }
  ],
  "booking_rules": {
    "earliestBookingHours": 2, // Must book at least 2 hours ahead
    "latestBookingHours": 168 // Can book up to 7 days ahead
  },
  "hotel_settings": {
    "blackoutDates": [
      {
        "dateFrom": "2024-12-24",
        "dateTo": "2024-12-26",
        "notes": "Christmas blackout"
      }
    ]
  }
}
```

### Holiday Handling

- Holidays are stored in the `holidays` table
- Each holiday has an `organization_id` and a `date`
- Holidays block availability for both services and reservations
- For reservations, any date in the check-in to check-out range that is a holiday blocks the entire booking

### Blackout Dates

- Blackout dates are configured in `availability_settings.config.hotel_settings.blackoutDates`
- Can be single dates or date ranges
- Block availability for both services and reservations
- For reservations, any overlap with the check-in/check-out range blocks the booking

### Booking Status Impact

**Service Bookings:**
- **Block availability:** `'pending'`, `'confirmed'`
- **Do NOT block:** `'completed'`, `'cancelled'`, `'no-show'`

**Reservation Bookings:**
- **Block availability:** `'pending'`, `'confirmed'`, `'checked_in'`
- **Do NOT block:** `'completed'`, `'cancelled'`, `'checked_out'`

---

## Comparison Summary

| Aspect | Service Availability | Lodging Availability |
|--------|---------------------|---------------------|
| **Endpoint** | `/api/internal/availability/services` | `/api/internal/availability/reservation` |
| **Time Granularity** | Specific time slots (minutes) | Date ranges (check-in/check-out) |
| **Staff Required** | ✅ Yes (must have assigned staff) | ❌ No |
| **Slot Generation** | Calculates available time slots per staff | Returns available room types |
| **Conflict Detection** | Staff bookings + breaks + leave | Room bookings only |
| **Duration** | Service duration from config | Check-in to check-out range |
| **Capacity** | N/A (one booking per slot) | Guest capacity filtering |
| **Extras** | N/A | Attached to rooms as add-ons |
| **Business Hours** | ✅ Enforced (generates slots within hours) | ❌ Not enforced (date-based) |
| **Break Times** | ✅ Enforced (excludes break periods) | ❌ N/A |
| **Leave Handling** | ✅ Excludes staff on leave | ❌ N/A |
| **Booking Window** | ✅ Earliest/latest booking rules | ✅ Earliest/latest booking rules |
| **Blackout Dates** | ✅ Blocks entire date | ✅ Blocks date range |
| **Holidays** | ✅ Blocks entire date | ✅ Blocks if any date in range |

---

## Error Handling

### Service Availability Errors

| Error Message | HTTP Status | Cause |
|--------------|-------------|-------|
| `"Service not found or inactive."` | 422 | Service doesn't exist, wrong org, or inactive |
| `"Availability settings not configured for this organization."` | 422 | Missing availability_settings record |
| `"Business is closed on the selected date."` | 422 | Business hours indicate closed |
| `"Selected date falls within blackout dates."` | 422 | Date is in blackout range |
| `"Selected date is marked as a holiday."` | 422 | Date is in holidays table |
| `"Invalid business hours configuration for selected date."` | 422 | Business hours config is invalid |

### Lodging Availability Errors

| Error Message | HTTP Status | Cause |
|--------------|-------------|-------|
| `"Bookings must be made at least {N} hours in advance."` | 422 | Check-in too soon (earliest booking rule) |
| `"Bookings can only be made up to {N} hours ahead."` | 422 | Check-in too far (latest booking rule) |
| `"Requested dates fall within blackout dates."` | 200 (empty rooms) | Date range overlaps blackout |
| `"Requested dates fall within organization holidays."` | 200 (empty rooms) | Date range includes holiday |
| `"No active room types found for this organization."` | 200 (empty rooms) | No rooms configured |

---

## Performance Considerations

### Service Availability

- **Staff Query:** Uses `INNER JOIN` with `staff_services` junction table (indexed)
- **Bookings Query:** Filters by organization, booking type, staff IDs, status, and date range (multiple indexes)
- **Slot Generation:** In-memory calculation (fast, but can be CPU-intensive for long business hours)

### Lodging Availability

- **Room Query:** Simple filter by organization, type, canonical_key, and active status (indexed)
- **Bookings Query:** Uses PostgreSQL range overlap operator with GIST index (very efficient)
- **Extras Query:** Single query for all extras, then in-memory filtering per room

### Indexes Used

**Service Availability:**
- `catalog_items(organization_id, type, id)`
- `staff_services(staff_id, service_id)`
- `bookings(organization_id, booking_type, staff_id, status, starts_at, ends_at)`
- `staff_leave(staff_id, start_date, end_date)`

**Lodging Availability:**
- `catalog_items(organization_id, type, canonical_key, is_active)`
- `bookings` GIST index on `tstzrange(starts_at, ends_at)` for range overlap queries
- `holidays(organization_id, date)`

---

## Best Practices

1. **Cache availability results** for frequently queried dates (TTL: 1-5 minutes)
2. **Use date ranges efficiently** - query specific dates for services, reasonable ranges for reservations
3. **Handle empty results gracefully** - empty slots/rooms don't always mean an error
4. **Respect booking windows** - validate earliest/latest booking rules client-side before calling
5. **Monitor performance** - slot generation can be slow for organizations with many staff members and long business hours

---

## Future Enhancements

Potential improvements:
- **Caching layer** for availability calculations
- **Batch availability queries** (multiple services/dates in one call)
- **Availability calendar** endpoint (month view with availability indicators)
- **Real-time updates** via WebSocket for live availability changes
- **Waitlist support** when no slots/rooms available
