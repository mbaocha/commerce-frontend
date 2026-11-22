# API Endpoints Documentation

This document lists all API endpoints exposed by the DialogCart application.

## Authentication

### `/api/auth/[...clerk]`
- **Methods:** `GET`, `POST`
- **Description:** Clerk authentication webhook handler
- **Access:** Public (handled by Clerk)

---

## Onboarding & Configuration

### `/api/onboarding/load`
- **Method:** `GET`
- **Description:** Batch load all onboarding data (organization, availability, holidays, staff, services, payments, FAQs)
- **Authentication:** Required (Clerk)
- **Response:** JSON with all onboarding data

### `/api/init-faqs`
- **Method:** `GET`
- **Description:** Initialize FAQ templates
- **Authentication:** Unknown

---

## Payments & Billing

### `/api/payments/save-plan`
- **Method:** `POST`
- **Description:** Save payment plan configuration
- **Authentication:** Required (Clerk)
- **Body:** Payment plan details

### `/api/payments/webhook`
- **Method:** `POST` (if exists)
- **Description:** Payment webhook handler
- **Access:** Public (webhook signature verification required)

---

## Stripe Integration

### `/api/stripe/create-checkout-session`
- **Method:** `POST`
- **Description:** Create Stripe checkout session for subscription
- **Authentication:** Required (Clerk)
- **Body:** `{ plan, priceId }`

### `/api/stripe/cancel-subscription`
- **Method:** `POST`
- **Description:** Cancel Stripe subscription
- **Authentication:** Required (Clerk)

### `/api/stripe/webhook`
- **Method:** `POST`
- **Description:** Stripe webhook handler for subscription events
- **Access:** Public (Stripe signature verification required)
- **Events:** Handles subscription lifecycle events

### `/api/stripe/embedded-onboarding`
- **Methods:** `GET`, `POST`
- **Description:** Stripe Connect embedded onboarding flow
- **Authentication:** Required (Clerk)
- **GET:** Retrieve onboarding status
- **POST:** Initiate/update onboarding

### `/api/stripe/connect`
- **Method:** `POST`
- **Description:** Connect Stripe account
- **Authentication:** Required (Clerk)

### `/api/stripe/account-status`
- **Method:** `POST`
- **Description:** Check Stripe account status
- **Authentication:** Required (Clerk)

### `/api/stripe/verify-session`
- **Method:** `GET`
- **Description:** Verify Stripe checkout session
- **Authentication:** Required (Clerk)
- **Query Params:** `session_id`

### `/api/stripe/test-connection`
- **Method:** `GET`
- **Description:** Test Stripe API connection
- **Authentication:** Required (Clerk)

---

## Internal API (WhatsApp/External Integrations)

### Bookings

#### `/api/internal/bookings`
- **Method:** `POST`
- **Description:** Create a new booking
- **One-liner:** Create a service or reservation booking in one call.
- **Access:** Public (internal API)
- **Body:** Booking payload with validation
- **Headers:** `x-booking-hold-minutes` (optional, default: 15)
- **Response (201):**
  - `booking`: `{ id, booking_code, status, total_amount, hold_expires_at, starts_at, ends_at, reservation_fee, type }`

#### `/api/internal/bookings/intent`
- **Method:** `POST`
- **Description:** Create payment intent for a booking
- **One-liner:** Generate a payment intent for an existing booking.
- **Access:** Public (internal API)
- **Body:** `{ booking_id, payment: { amount, currency, method: 'stripe' } }`

#### `/api/internal/bookings/[bookingCode]`
- **Method:** `GET`, `PATCH`
- **Description:**
  - `GET`: Get booking details by booking code
  - `PATCH`: Reschedule or modify a booking
- **One-liner:** Fetch or update a booking by its code.
- **Access:** Public (internal API)
- **Query Params:** `organization_id` (required)
- **PATCH Body:**
  ```json
  {
    "updates": {
      "starts_at": "2024-01-20T14:00:00Z", // Optional: New start time
      "ends_at": "2024-01-20T15:00:00Z", // Optional: New end time
      "staff_id": 5, // Optional: Change staff (for service bookings)
      "notes": "Customer requested reschedule" // Optional: Notes about the change
    }
  }
  ```
- **PATCH Validation:**
  - Validates minimum reschedule notice from organization settings (`rescheduleBeforeHours`)
  - Checks time slot availability
  - Verifies staff availability (if staff changed)
  - Ensures booking is in modifiable status (`upcoming`, `confirmed`, `pending`)

#### `/api/internal/bookings/[bookingCode]/cancel`
- **Method:** `POST`
- **Description:** Cancel a booking by booking code
- **One-liner:** Cancel a booking using its booking code.
- **Access:** Public (internal API)

#### `/api/internal/bookings/[bookingCode]/cancellation-quote`
- **Method:** `GET`
- **Description:** Get cancellation quote for a booking
- **One-liner:** Retrieve fees/refund quote before canceling.
- **Access:** Public (internal API)
- **Query Params:** `organization_id` (required)

#### `/api/internal/bookings/[bookingCode]/payment-status`
- **Method:** `GET`
- **Description:** Get payment status and details for a booking
- **One-liner:** Check payment status and balances for a booking.
- **Access:** Public (internal API)
- **Query Params:** `organization_id` (required)
- **Response:**
  - `payment_required` (boolean): `true` if `balance_due > 0`, simplifies WhatsApp agent logic
  - `payment_summary`: Total amount, paid amount, balance due, currency, payment status
  - `payments`: Array of all payments for the booking
  - `next_payment_due`: Amount and due date for next payment

#### `/api/internal/bookings/[bookingCode]/payment-url`
- **Method:** `GET`
- **Description:** Retrieve payment URL for an existing booking (if payment intent was created)
- **One-liner:** Get a reusable payment link for a booking.
- **Access:** Public (internal API)
- **Query Params:** `organization_id` (required)
- **Response:**
  - `booking_code`: Booking code
  - `payment_url`: Stripe payment link URL (null if no payment intent exists)
  - `payment_intent_id`: Stripe payment intent ID (null if not created)
  - `has_payment_intent`: Boolean indicating if payment intent exists
- **Note:** Useful for WhatsApp queries like "send me the payment link again"

#### `/api/internal/bookings/[bookingCode]/confirm`
- **Method:** `POST`
- **Description:** Manually confirm a booking (e.g., after offline payment or if webhook failed)
- **One-liner:** Manually set a booking to confirmed.
- **Access:** Public (internal API)
- **Query Params:** `organization_id` (required)
- **Response:**
  - `booking`: Booking details with updated status
    - `id`: Booking ID
    - `booking_code`: Booking code
    - `status`: New status (confirmed)
    - `previous_status`: Previous status before confirmation
- **Validation:**
  - Only `pending` or `upcoming` bookings can be confirmed
  - Returns error if booking is already confirmed or in non-confirmable status
- **Note:** Useful when payment is made offline or webhook confirmation fails

#### `/api/internal/bookings/[bookingCode]/confirmation`
- **Method:** `GET`
- **Description:** Get formatted booking confirmation message ready for WhatsApp
- **One-liner:** Fetch a WhatsApp-ready confirmation message for a booking.
- **Access:** Public (internal API)
- **Query Params:** `organization_id` (required)
- **Response:**
  - `booking_code`: Booking code
  - `formatted_message`: WhatsApp-ready formatted confirmation text
  - `details`: Structured booking details:
    - `booking_type`: 'service' or 'room'
    - `service_name` or `room_type_name`: Item name
    - `date`: Formatted date (e.g., "Monday, January 15, 2024")
    - `time`: Formatted time (e.g., "10:00 AM")
    - `duration_minutes`: Duration in minutes
    - `staff_name`: Staff member name (for services)
    - `customer_name`: Customer name
    - `total_amount`, `paid_amount`, `balance_due`: Payment amounts
    - `currency`: Currency code
    - `payment_status`: Payment status
    - `status`: Booking status
- **Note:** Returns pre-formatted message optimized for WhatsApp delivery

### Customers

#### `/api/internal/customers`
- **Method:** `POST`
- **Description:** Register/upsert a customer
- **One-liner:** Create or update a customer record.
- **Access:** Public (internal API)
- **Body:** Customer registration payload with validation

### Organizations

#### `/api/internal/organizations/[organizationId]/details`
- **Method:** `GET`
- **Description:** Get organization details
- **One-liner:** Fetch org profile/settings for the given ID.
- **Access:** Public (internal API)

#### `/api/internal/organizations/[organizationId]/customers`
- **Method:** `GET`
- **Description:** Get customers for an organization
- **One-liner:** List customers belonging to an organization.
- **Access:** Public (internal API)

#### `/api/internal/organizations/[organizationId]/customers/[customerId]/bookings`
- **Method:** `GET`
- **Description:** Get booking history for a customer
- **One-liner:** List bookings for a specific customer in an org.
- **Access:** Public (internal API)
- **Alternative:** `/api/internal/organizations/[organizationId]/bookings?customer_phone={phone}`
- **Query Params:**
  - `customer_phone` (string, optional): Customer phone number (REQUIRED if customerId not in path)
  - `customer_email` (string, optional): Customer email (alternative to phone)
  - `upcoming_only` (boolean, optional, default: false): If true, only return bookings with status 'upcoming'
  - `status` (string, optional): Filter by booking status (`upcoming`, `completed`, `cancelled`, `no-show`)
  - `booking_type` (string, optional): Filter by type (`service`, `room`)
  - `date_from` (ISO date string, optional): Start date filter
  - `date_to` (ISO date string, optional): End date filter
  - `limit` (number, optional, default: 20, max: 100): Number of results
  - `offset` (number, optional, default: 0): Pagination offset
- **Validation:** Either `customerId` (path param) OR `customer_phone`/`customer_email` (query param) must be provided

#### `/api/internal/organizations/[organizationId]/bookings/search`
- **Method:** `GET`
- **Description:** Universal booking search endpoint - flexible search across all bookings with customer, date, and status filters
- **One-liner:** Search bookings (service/reservation) with rich filters.
- **Access:** Public (internal API)
- **Query Params:**
  - **Customer Filters** (at least one optional):
    - `customer_id` (number, optional): Customer ID
    - `customer_phone` (string, optional): Customer phone number
    - `customer_email` (string, optional): Customer email
  - **Date Filters** (optional):
    - `date` (YYYY-MM-DD, optional): Single date - finds bookings that overlap with this date
    - `date_from` (ISO datetime or YYYY-MM-DD, optional): Start date filter
    - `date_to` (ISO datetime or YYYY-MM-DD, optional): End date filter
  - **Status Filters** (optional):
    - `status` (enum, optional): Single status (`upcoming`, `completed`, `cancelled`, `no-show`, `pending`, `confirmed`)
    - `status_in` (string, optional): Comma-separated list of statuses (e.g., "upcoming,confirmed")
    - `upcoming_only` (boolean, optional): Quick filter for upcoming bookings only
  - **Other Filters** (optional):
    - `booking_type` (enum, optional): Filter by type (`service`, `reservation`)
    - `has_balance_due` (boolean, optional): Only bookings with outstanding balance
  - **Pagination** (optional):
    - `limit` (number, optional, default: 20, max: 100): Number of results per page
    - `offset` (number, optional, default: 0): Pagination offset
  - **Sorting** (optional):
    - `sort_by` (enum, optional, default: `starts_at`): Sort field (`starts_at`, `created_at`, `booking_code`)
    - `sort_order` (enum, optional, default: `desc`): Sort direction (`asc`, `desc`)
- **Response:**
  - `bookings`: Array of booking results with:
    - `id`: Booking ID
    - `booking_code`: Booking code
    - `booking_type`: 'service' or 'reservation'
    - `status`: Booking status
    - `starts_at`, `ends_at`: Booking time range (ISO timestamps)
    - `item`: `{ id, name, canonical_key, domain }`
    - `service_name` or `room_name` (legacy `room_type_name` also returned): Item name
    - `staff_name`: Staff member name (for services)
    - `total_amount`, `paid_amount`, `balance_due`: Payment amounts
    - `currency`: Currency code
    - `customer`: Customer details (id, name, phone, email)
    - `created_at`: Booking creation timestamp
  - `total`: Total number of matching bookings
  - `has_more`: Boolean indicating if more results available
  - `limit`, `offset`: Pagination parameters
- **Use Cases:**
  - "Do I have anything booked today?" → `?date=2024-01-15&customer_phone=+1234567890`
  - "List all future bookings for this phone number" → `?customer_phone=+1234567890&date_from=2024-01-15&status=upcoming`
  - "Did I book anything last month?" → `?customer_phone=+1234567890&date_from=2024-01-01&date_to=2024-01-31`
  - "Find all bookings for +23480XXXXXXX" → `?customer_phone=+23480XXXXXXX`
  - "Next upcoming booking" → `?customer_phone=+1234567890&upcoming_only=true&limit=1&sort_by=starts_at&sort_order=asc`
  - "Calendar view for today" → `?date=2024-01-15`
  - "All unpaid bookings" → `?has_balance_due=true`
- **Note:** All filters are optional - can search all bookings for organization if no filters provided. This is the most flexible booking search endpoint.

#### `/api/internal/customers/[customerId]/financial-summary`
- **Method:** `GET`
- **Description:** Get comprehensive financial summary for a customer across all bookings
- **One-liner:** Summarize a customer's balances and booking spend.
- **Access:** Public (internal API)
- **Query Params:** `organization_id` (required)
- **Response:**
  - `customer_id`: Customer ID
  - `customer_name`: Customer name
  - `total_outstanding_balance`: Total amount owed across all unpaid bookings
  - `currency`: Currency code
  - `unpaid_bookings_count`: Number of bookings with outstanding balance
  - `unpaid_bookings`: Array of unpaid/partially paid bookings:
    - `booking_code`: Booking code
    - `booking_id`: Booking ID
    - `booking_type`: 'service' or 'room'
    - `service_name` or `room_name`: Item name
    - `starts_at`: Booking start time (ISO string)
    - `total_amount`, `paid_amount`, `balance_due`: Payment amounts
    - `status`: Booking status
  - `last_payment_date`: Date of most recent payment (ISO string, null if none)
  - `last_payment_amount`: Amount of most recent payment (null if none)
  - `total_lifetime_spent`: Total amount customer has paid across all bookings
  - `total_lifetime_bookings`: Total number of bookings (all statuses)
- **Note:** Critical for queries like "How much do I owe overall?" or "Do I have unsettled payments?"

#### `/api/internal/organizations/[organizationId]/services`
- **Method:** `GET`
- **Description:** Get list of active services for an organization (lightweight service discovery)
- **One-liner:** List active services for an organization.
- **Access:** Public (internal API)
- **Query Params:**
  - `category` (string, optional): Filter by service category
  - `is_active` (boolean, optional): Filter by active status (default: true)
- **Response:** Returns object with:
  - `catalog_last_updated_at`: ISO timestamp of the most recent catalog item update for the org (tenant-wide)
  - `services`: Array of services with:
    - `id`: Service ID
    - `name`: Service name
    - `description`: Service description/details
    - `category`: Service category
    - `price`: Service price
    - `duration`: Service duration in minutes
    - `service_family`: Service family display name (e.g., "Massage", "Haircut", "Facial")
    - `service_family_id`: Service family ID (canonicalKey)
    - `is_active`: Active status
  - `business_category_id`: Organization's business category ID
- **Note:** Lightweight response optimized for WhatsApp queries like "what services do you offer?"

#### `/api/internal/organizations/[organizationId]/reservation`
- **Method:** `GET`
- **Description:** Reservation discovery for reservation (room) tenants, combining room types and extras
- **One-liner:** List active rooms and extras for reservations.
- **Access:** Public (internal API)
- **Query Params:**
  - `is_active` (boolean, optional, default: true): Applies to both room types and extras
  - `room_category` (string, optional): Filter room types by category
  - `extra_category` (string, optional): Filter extras by category
- **Response:** Returns object with:
  - `catalog_last_updated_at`: ISO timestamp of the most recent catalog item update for the org
  - `business_category_id`: Organization's business category ID
  - `rooms`: Array of rooms with:
    - `id`, `name`, `description`, `category`, `price_per_night`, `currency`,
      `max_guests`, `inventory_count`, `min_stay_nights`, `max_stay_nights`,
      `images`, `is_active`
  - `extras`: Array of extras with:
    - `id`, `name`, `description`, `price`, `currency`, `category`, `charge_type`,
      `applies_to_all`, `applicable_services`, `applicable_room_types`, `is_active`
- **Note:** Lightweight response optimized for hotel/reservation discovery in a single call

> **Deprecated:** The following endpoints are deprecated. Use `/api/internal/organizations/[organizationId]/reservation` instead.
>
> - `/api/internal/organizations/[organizationId]/room-types`
> - `/api/internal/organizations/[organizationId]/extras`
>
> Both now return HTTP 410 Gone with a message directing consumers to `/reservation`. The `/reservation` endpoint supports `is_active`, `room_category`, and `extra_category` filters and returns both room types and extras in one payload.

#### `/api/internal/organizations/[organizationId]/staff`
- **Method:** `GET`
- **Description:** Get lightweight staff directory for an organization
- **Access:** Public (internal API)
- **Query Params:**
  - `role` (string, optional): Filter by staff role
  - `is_available` (boolean, optional): Filter by availability status
- **Response:** Returns array of staff members with:
  - `id`: Staff ID
  - `name`: Staff name
  - `role`: Staff role (e.g., "therapist", "barber", "stylist")
  - `gender`: Staff gender (currently null - not in schema yet)
  - `photo`: Staff photo URL (currently null - not in schema yet)
  - `services`: Array of services this staff member can perform (by role matching)
    - `id`: Service ID
    - `name`: Service name
- **Note:** Lightweight directory optimized for queries like "Who are your therapists?" or "Do you have female barbers?" Does not require date parameter (unlike availability/staff endpoint)

#### `/api/internal/organizations/[organizationId]/hours`
- **Method:** `GET`
- **Description:** Get business hours and holiday/blackout information
- **Access:** Public (internal API)
- **Response:** Returns structured hours data:
  - `business_hours`: Array of daily hours (Mon-Sun) with:
    - `day_of_week`: Day number (0=Sunday, 1=Monday, ..., 6=Saturday)
    - `opening_time`: Opening time (HH:MM format) or null if closed
    - `closing_time`: Closing time (HH:MM format) or null if closed
    - `closed`: Boolean indicating if business is closed on this day
  - `holidays`: Array of holiday dates with notes
  - `blackout_dates`: Array of blackout date ranges with notes
- **Note:** Optimized for bot queries like "Are you open today?" and "What time do you close?"

#### `/api/internal/organizations/[organizationId]/faqs`
- **Method:** `GET`
- **Description:** Search FAQs for an organization using vector similarity search
- **Access:** Public (internal API)
- **Query Params:**
  - `query` (required): Search query text (1-500 characters)
  - `limit` (optional, default: `5`): Maximum number of results (1-20)
  - `threshold` (optional, default: `0.7`): Minimum similarity score (0-1)
  - `vector_candidates` (optional, default: `3`): Number of top vector matches to retrieve before filtering (1-10)
  - `tone` (optional): Filter by tone (e.g., "friendly", "professional")
  - `category` (optional): Filter by FAQ category (e.g., "general", "payments", "services", "policies")
- **Response:** Returns FAQs with similarity scores, including WhatsApp-friendly answer variants if available

### Services

#### `/api/internal/services/[serviceId]`
- **Method:** `GET`
- **Description:** Get full details of a single service
- **Access:** Public (internal API)
- **Response:** Returns complete service information:
  - `id`: Service ID
  - `name`: Service name
  - `description`: Full service description
  - `price`: Service price
  - `duration_minutes`: Service duration in minutes
  - `category`: Service category
  - `staff_roles`: Array of staff roles that can perform this service
  - `upsell_extras`: Array of available upsell extras/add-ons for this service
- **Note:** Optimized for queries like "what's included in hydrafacial?"

### Availability

#### `/api/internal/availability/services`
- **Method:** `GET`
- **Description:** Get service availability
- **One-liner:** Return time slots for a service on a date.
- **Access:** Public (internal API)
- **Query Params:** `organization_id`, date range

#### `/api/internal/availability/reservation`
- **Method:** `GET`
- **Description:** Get reservation (room) availability
- **One-liner:** Return available room types for a date range.
- **Access:** Public (internal API)
- **Query Params:** `organization_id`, date range

#### `/api/internal/availability/staff`
- **Method:** `GET`
- **Description:** Get staff availability for a specific date
- **One-liner:** Show staff availability/slots for a date (optionally by service/role).
- **Access:** Public (internal API)
- **Query Params:**
  - `organization_id` (number, required): Organization ID
  - `date` (ISO date string, required): Date to check availability (YYYY-MM-DD)
  - `service_id` (number, optional): Filter by service (checks role matching)
  - `role` (string, optional): Filter by staff role
  - `time_from` (HH:MM format, optional): Start time filter
  - `time_to` (HH:MM format, optional): End time filter
  - `duration_minutes` (number, optional, default: 60): Required duration for slot
- **Response:**
  - `service_duration_minutes`: Service duration if `service_id` provided
  - `staff`: Array of staff with:
    - Work schedule (start/end times, break times)
    - Availability status (on leave, available slots, booked slots)
    - Each slot includes `duration_minutes` and booking details
  - `total_available`: Count of available staff
  - `total_staff`: Total staff count

#### `/api/internal/staff/[staffId]`
- **Method:** `GET`
- **Description:** Get detailed information about a specific staff member
- **One-liner:** Fetch staff profile and schedule context.
- **Access:** Public (internal API)
- **Query Params:** `organization_id` (required)
- **Response:**
  - `id`: Staff ID
  - `name`: Staff name
  - `role`: Staff role (e.g., "therapist", "barber")
  - `work_start_time`, `work_end_time`: Standard work hours
  - `break_start_time`, `break_end_time`: Break times
  - `is_available`: Current availability status
  - `services`: Array of services this staff member can perform:
    - `id`: Service ID
    - `name`: Service name
    - `category`: Service category
    - `duration_minutes`: Service duration
  - `bio`: Staff bio (currently null - not in schema yet)
  - `photo`: Staff photo URL (currently null - not in schema yet)
  - `skills`: Array of skills (currently empty - not in schema yet)
- **Note:** Useful for queries like "Who will attend to me?" or "Tell me about Sarah". Services are inferred from role matching and actual booking history

### Payments (Internal)

#### `/api/internal/payments/webhook`
- **Method:** `POST`
- **Description:** Internal payment webhook handler
- **Access:** Public (webhook signature verification required)
- **Events:** `payment_intent.succeeded`, `payment_intent.payment_failed`, `charge.refunded`, `refund.succeeded`

---

## Testing & Development

### `/api/test`
- **Methods:** `GET`, `POST`
- **Description:**
  - `GET`: Health check endpoint
  - `POST`: Seed test appointment data
- **Access:** Public (development/testing)

---

## Security Notes

1. **Public Endpoints:** The `/api/internal/*` endpoints are designed for external integrations (e.g., WhatsApp) and are publicly accessible. Ensure proper validation and rate limiting.

2. **Webhook Endpoints:** Webhook endpoints (`/api/stripe/webhook`, `/api/internal/payments/webhook`) require signature verification to prevent unauthorized access.

3. **Authentication:** Most endpoints require Clerk authentication. The middleware handles authentication checks.

4. **Rate Limiting:** Consider implementing rate limiting for public endpoints, especially:
   - `/api/internal/bookings`
   - `/api/internal/customers`
   - `/api/internal/availability/*`

5. **CORS:** If these endpoints are called from external domains, ensure CORS is properly configured.

---

## Locale Support

Some endpoints may support locale prefixes (e.g., `/en/api/...` or `/fr/api/...`) depending on middleware configuration. Check `src/middleware.ts` for locale-specific routing.

---

## Environment Variables Required

- `STRIPE_SECRET_KEY` - For Stripe API calls
- `STRIPE_WEBHOOK_SECRET` - For webhook signature verification
- `CLERK_SECRET_KEY` - For authentication
- `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` - For client-side Clerk
- `DATABASE_URL` - For database operations
