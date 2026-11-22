# Duplicate Cancellations Fix

## Problem

Multiple cancellation records were being created for the same booking, causing duplicate entries in the UI. This happened because:

1. Multiple cancellation attempts were made (due to timeouts/retries)
2. Each attempt created a new cancellation record
3. No deduplication was applied when displaying cancellations
4. No unique constraint prevented duplicates at the database level

## Solution Implemented

Three layers of protection have been implemented:

### 1. UI-Level Deduplication ✅

**File**: `src/app/actions/dashboard.ts`

Added deduplication logic to keep only the most recent cancellation per booking when displaying cancellations:

```typescript
// Deduplicate cancellations - keep only the most recent cancellation per booking
const cancellationsMap = new Map<number, typeof cancellationsRows[0]>();
cancellationsRows.forEach((row) => {
  const bookingId = row.booking?.id;
  if (bookingId) {
    const existing = cancellationsMap.get(bookingId);
    if (!existing || (row.cancelledAt && existing.cancelledAt && row.cancelledAt > existing.cancelledAt)) {
      cancellationsMap.set(bookingId, row);
    }
  }
});
```

**Benefit**: Immediate fix - UI no longer shows duplicates

### 2. Application-Level Prevention ✅

**Files Updated**:
- `src/services/cancellation/CancellationService.ts`
- `src/services/bookings.ts`

Added checks before inserting cancellation records. If a cancellation already exists, it updates the existing record instead of creating a duplicate:

```typescript
// Check if cancellation record already exists
const existingCancellations = await tx
  .select({ id: cancellationsSchema.id })
  .from(cancellationsSchema)
  .where(/* ... */)
  .limit(1);

if (existingCancellations.length > 0) {
  // Update existing instead of creating duplicate
  await tx.update(cancellationsSchema).set({...}).where(...);
} else {
  // Create new cancellation
  await tx.insert(cancellationsSchema).values({...});
}
```

**Benefit**: Prevents new duplicates from being created

### 3. Database-Level Constraint ✅

**File**: `migrations/0023_add_cancellations_unique_constraint.sql`

Added a unique constraint at the database level:

```sql
ALTER TABLE cancellations
ADD CONSTRAINT cancellations_booking_unique 
UNIQUE (organization_id, booking_type, booking_id);
```

**Benefit**: Database enforces uniqueness, preventing duplicates even if application logic fails

## Migration Steps

### Step 1: Clean Up Existing Duplicates

Run the cleanup script **before** running the migration:

```bash
psql -d your_database -f scripts/cleanup-duplicate-cancellations.sql
```

Or manually run the SQL queries in `scripts/cleanup-duplicate-cancellations.sql`

### Step 2: Run Migration

Apply the unique constraint migration:

```bash
npm run db:migrate
```

Or manually run:

```bash
psql -d your_database -f migrations/0023_add_cancellations_unique_constraint.sql
```

## Verification

After implementing the fixes:

1. **Check UI**: Cancelled bookings should appear only once in the "Cancelled" tab
2. **Check Database**: Run the verification query in `scripts/cleanup-duplicate-cancellations.sql` to confirm no duplicates remain
3. **Test Cancellation**: Try canceling a booking multiple times - should update existing record instead of creating duplicates

## Files Changed

- ✅ `src/app/actions/dashboard.ts` - Added deduplication in query
- ✅ `src/services/cancellation/CancellationService.ts` - Added check before insert
- ✅ `src/services/bookings.ts` - Added check before insert in `cancelBookingByCode`
- ✅ `migrations/0023_add_cancellations_unique_constraint.sql` - Added unique constraint
- ✅ `scripts/cleanup-duplicate-cancellations.sql` - Cleanup script

## Notes

- The unique constraint migration will automatically clean up duplicates before adding the constraint
- Existing code paths that already check for duplicates (`RefundService`, `[bookingId]/cancellation/route.ts`) remain unchanged as they already handle this correctly
- The deduplication in the UI ensures immediate fix even before migration is run

