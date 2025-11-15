# Hotel Name Storage Analysis

## Summary of Where Names Are Stored for Hotels

### 1. PRIMARY GUEST NAME

**Location 1: `customers` table - `name` column**
- **Database**: `customers.name` (VARCHAR 255, NOT NULL)
- **When stored**: 
  - During booking creation (`createManualBooking`) - line 1553 in `dashboard.ts`
  - During check-in (`checkInBooking`) - line 558-564 in `dashboard.ts` (if name is edited)
- **Purpose**: This is the **official customer record** linked to the booking via `bookings.customer_id`
- **Note**: This name may initially be the booker's name, but can be updated during check-in to reflect the actual primary guest

**Location 2: `bookings.meta.checkIn` (NOT stored)**
- **Status**: Primary guest name is NOT stored in booking meta during check-in
- **Reason**: The primary guest name is stored in the `customers` table, not in meta
- **Code reference**: `checkInBooking` function (lines 475-571 in `dashboard.ts`) updates `customers.name` but does NOT store it in `meta.checkIn`

**Summary**: Primary guest name is stored ONLY in `customers.name` (single source of truth)

---

### 2. ADDITIONAL GUEST NAMES

**Location: `bookings.meta.checkIn.additionalGuests[]`**
- **Database**: `bookings.meta` (JSONB) → `checkIn.additionalGuests` array
- **Structure**: 
  ```json
  {
    "checkIn": {
      "additionalGuests": [
        {
          "name": "Guest Name",
          "isAdult": true/false,
          "dateOfBirth": "YYYY-MM-DD" (optional),
          "idType": "passport" (optional),
          "idNumber": "12345" (optional)
        }
      ]
    }
  }
  ```
- **When stored**: During check-in (`checkInBooking`) - lines 488-496 in `dashboard.ts`
- **Code reference**: 
  - Saved: `dashboard.ts` line 489-495
  - Read: `BusinessDashboard2.tsx` line 1002 (metaCheckIn)
- **Purpose**: Booking-specific guest information (not linked to customer records)
- **Note**: Additional guests are NOT stored in the `customers` table - they only exist in booking meta

**Summary**: Additional guest names are stored ONLY in `bookings.meta.checkIn.additionalGuests[]` (single source of truth)

---

### 3. BOOKER NAME

**Location: `bookings.meta.booked_by`**
- **Database**: `bookings.meta` (JSONB) → `booked_by` object
- **Structure**:
  ```json
  {
    "booked_by": {
      "name": "Booker Name",
      "email": "booker@example.com" (optional),
      "phone": "+1234567890" (optional)
    }
  }
  ```
- **When stored**: 
  - **CURRENT STATUS**: NOT currently saved during booking creation
  - **Code reference**: 
    - Read: `BusinessDashboard2.tsx` lines 1010-1016 (extracted from meta)
    - Display: `BusinessDashboard2.tsx` lines 4206-4231 (shown in check-in drawer)
  - **Missing implementation**: `createManualBooking` function (lines 1543-1762 in `dashboard.ts`) does NOT save `booked_by` to meta
- **Purpose**: Store information about who made the booking (may be different from primary guest)
- **Note**: Currently only read/displayed if it exists, but not written during booking creation

**Summary**: Booker name is INTENDED to be stored in `bookings.meta.booked_by`, but is NOT currently being saved during booking creation

---

## Multiple Storage Locations Summary

### Primary Guest Name
- ✅ **Single location**: `customers.name`
- ❌ NOT stored in `bookings.meta.checkIn` (only customer record is updated)

### Additional Guest Names
- ✅ **Single location**: `bookings.meta.checkIn.additionalGuests[]`
- ❌ NOT stored in `customers` table (booking-specific only)

### Booker Name
- ⚠️ **Intended location**: `bookings.meta.booked_by`
- ❌ **NOT currently saved** during booking creation
- ✅ **Can be read/displayed** if manually added to meta

---

## Code References

### Primary Guest Name Storage
- **Save during booking**: `src/app/actions/dashboard.ts:1553` (`createManualBooking`)
- **Update during check-in**: `src/app/actions/dashboard.ts:558-564` (`checkInBooking`)
- **Read**: `src/app/actions/dashboard.ts:1113` (via `booking.customer.name`)

### Additional Guest Names Storage
- **Save during check-in**: `src/app/actions/dashboard.ts:488-496` (`checkInBooking`)
- **Read**: `src/features/business-dashboard/BusinessDashboard2.tsx:1002` (via `metaCheckIn.additionalGuests`)

### Booker Name Storage
- **Read**: `src/features/business-dashboard/BusinessDashboard2.tsx:1010-1016` (extracted from meta)
- **Display**: `src/features/business-dashboard/BusinessDashboard2.tsx:4206-4231` (check-in drawer)
- **Missing**: No code currently saves `booked_by` during `createManualBooking`

---

## Recommendations

1. **Primary Guest**: Already correctly stored in `customers.name` (single source of truth)
2. **Additional Guests**: Already correctly stored in `bookings.meta.checkIn.additionalGuests[]` (single source of truth)
3. **Booker**: Need to implement saving `booked_by` in `createManualBooking` function to store it in `bookings.meta.booked_by`

