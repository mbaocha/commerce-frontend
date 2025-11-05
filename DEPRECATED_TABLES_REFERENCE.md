# Deprecated Tables - Code References to Update

This document lists all code references that need to be updated before dropping deprecated tables.

## Tables to Drop (after updating code)

1. **`booking_rules`** - Consolidated into `availability_settings.config.booking_rules`
2. **`business_hours`** - Consolidated into `availability_settings.config.business_hours`
3. **`cancellation_rules`** - Consolidated into `availability_settings.config.cancellation_rules`
4. **`todo`** - Test/dev table, not used in production code
5. **`organization`** - Deprecated (use `organizations` instead)

---

## 1. booking_rules Table

### Files that need updating:

#### Actions:
- ✅ `src/app/actions/booking-rules.ts` - **UPDATE REQUIRED**
  - `saveBookingRules()` - Still writes to old table
  - `loadBookingRules()` - Still reads from old table
  - **Action**: Update to use `availability_settings` service

- ✅ `src/app/actions/organization.ts` - **UPDATE REQUIRED**
  - Line 26-31: Creates default booking rules in old table
  - **Action**: Remove or update to use `availability_settings`

#### Forms:
- ✅ `src/features/onboarding/GeneralAvailabilityForm.tsx` - **UPDATE REQUIRED**
  - Line 205-215: Loads from old `booking-rules` action
  - Line 224-231: Uses old booking rules data
  - **Action**: Update to use `loadAvailabilitySettingsAction`

#### Pages:
- ✅ `src/app/[locale]/(auth)/dashboard/page.tsx` - **UPDATE REQUIRED**
  - Line 571-572: Loads from old `booking-rules` action
  - Line 604-605: Uses old booking rules data
  - **Action**: Update to use `loadAvailabilitySettingsAction`

#### API Routes:
- ✅ `src/app/api/onboarding/load/route.ts` - **UPDATE REQUIRED**
  - Line 26: Loads from old `booking-rules` action
  - Line 42: Returns old booking rules data
  - **Action**: Update to use `loadAvailabilitySettingsAction`

---

## 2. business_hours Table

### Files that need updating:

#### Actions:
- ✅ `src/app/actions/business-hours.ts` - **UPDATE REQUIRED**
  - `saveBusinessHours()` - Still writes to old table
  - `loadBusinessHours()` - Still reads from old table
  - **Action**: Update to use `availability_settings` service

- ✅ `src/app/actions/organization.ts` - **UPDATE REQUIRED**
  - Line 15-20: Creates default business hours in old table
  - Line 54-57: Checks business hours from old table
  - **Action**: Remove or update to use `availability_settings`

#### Forms:
- ✅ `src/features/onboarding/GeneralAvailabilityForm.tsx` - **UPDATE REQUIRED**
  - Line 205-214: Loads from old `business-hours` action
  - Line 223: Uses old business hours data
  - **Action**: Update to use `loadAvailabilitySettingsAction`

#### Pages:
- ✅ `src/app/[locale]/(auth)/dashboard/page.tsx` - **UPDATE REQUIRED**
  - Line 567-569: Loads from old `business-hours` action
  - Line 600-601: Uses old business hours data
  - **Action**: Update to use `loadAvailabilitySettingsAction`

#### API Routes:
- ✅ `src/app/api/onboarding/load/route.ts` - **UPDATE REQUIRED**
  - Line 25: Loads from old `business-hours` action
  - Line 41: Returns old business hours data
  - **Action**: Update to use `loadAvailabilitySettingsAction`

---

## 3. cancellation_rules Table

### Files that need updating:

#### Actions:
- ✅ `src/app/actions/cancellation-rules.ts` - **UPDATE REQUIRED**
  - `saveCancellationRules()` - Still writes to old table
  - `getCancellationRules()` - Still reads from old table
  - **Action**: Update to use `availability_settings` service

#### Forms:
- ✅ `src/features/onboarding/GeneralAvailabilityForm.tsx` - **UPDATE REQUIRED**
  - Line 210: Loads from old `cancellation-rules` action
  - Line 218: Uses old cancellation rules data
  - Line 234-236: Uses old cancellation rules data
  - **Action**: Update to use `loadAvailabilitySettingsAction`

#### Pages:
- ✅ `src/app/[locale]/(auth)/dashboard/page.tsx` - **UPDATE REQUIRED**
  - Line 300-301: Loads from old `cancellation-rules` action
  - Line 303: Uses old cancellation rules data
  - **Action**: Update to use `loadAvailabilitySettingsAction`

#### API Routes:
- ✅ `src/app/api/onboarding/load/route.ts` - **UPDATE REQUIRED**
  - Line 30: Loads from old `cancellation-rules` action
  - Line 46: Returns old cancellation rules data
  - **Action**: Update to use `loadAvailabilitySettingsAction`

---

## 4. todo Table

### Status:
- ✅ **SAFE TO DROP** - Only defined in Schema, no code references found
- Only used in `src/models/Schema.ts` (line 57)
- No actions, forms, or pages use this table

---

## 5. organization Table (vs organizations)

### Status:
- ✅ **CONFIRMED UNUSED** - Safe to drop
  - `organization` (singular) - Only Stripe subscription fields, DEPRECATED
  - `organizations` (plural) - Full organization data, ACTIVE
  
- `organizationSchema` is defined in `Schema.ts` but **NEVER imported or used** in any code
- All code uses `organizationsSchema` (plural) - verified across entire codebase
- The `organization` table appears to be a legacy table from initial migration
- All Stripe subscription fields are already in `organizations` table
- **Action**: ✅ Safe to drop - confirmed unused

---

## Migration Strategy

### Step 1: Update all code references ✅ COMPLETED
1. ✅ Updated `GeneralAvailabilityForm.tsx` to use `loadAvailabilitySettingsAction`
2. ✅ Updated `dashboard/page.tsx` to use `loadAvailabilitySettingsAction`
3. ✅ Updated `onboarding/load/route.ts` to use `loadAvailabilitySettingsAction`
4. ⚠️ Old action files still exist but are no longer called:
   - `booking-rules.ts` - Can be deprecated/removed
   - `business-hours.ts` - Can be deprecated/removed
   - `cancellation-rules.ts` - Can be deprecated/removed
5. ✅ Updated `organization.ts` to not create default data in old tables

### Step 2: Migrate existing data ⚠️ READY
- ✅ Created migration script `0010_migrate_old_tables_to_availability_settings.sql`
- ⚠️ **ACTION REQUIRED**: Run migration and verify data integrity before dropping tables

### Step 3: Drop deprecated tables ⚠️ READY
- ✅ Created migration script `0011_drop_deprecated_tables.sql`
- ⚠️ **ACTION REQUIRED**: Run after verifying migration 0010 worked correctly
- Tables to drop:
  - `booking_rules`
  - `business_hours`
  - `cancellation_rules`
  - `todo` (verify unused first)
  - `organization` (verify unused first)

---

## Notes

- The new `availability_settings` table already has functions to handle all this data
- The transformation logic already exists in `src/app/actions/availability-settings.ts`
- Forms already use the new structure, they just need to load from the new source

