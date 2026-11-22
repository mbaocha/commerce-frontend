# Cancellation Service UPDATE Query Hang Issue

## Problem Summary

When attempting to cancel a booking via the CancellationService, the UPDATE query hangs indefinitely both in the application code and when executed directly in psql. The query never completes, causing the UI to freeze.

## Root Cause Analysis

**Primary Cause**: The UPDATE query is waiting on a lock held by another transaction that never finished (often "idle in transaction"). This is NOT a Postgres bug or EXCLUDE constraint issue - it's a transaction management problem.

**Key Insight**: Since the UPDATE hangs even in psql, this is a database-level lock wait, not a Drizzle/Next.js issue. The EXCLUDE GiST constraints are unlikely to be the cause because we're only updating `status`, `updated_at`, and `updated_by` - columns that don't affect the exclusion constraint checks.

## Symptoms

1. **UI Freeze**: Cancellation modal shows "Cancelling..." button state indefinitely
2. **Query Hangs**: The UPDATE query hangs at database level (confirmed in psql)
3. **No Error**: No error is thrown, the query simply never completes
4. **Transaction Stuck**: The database transaction remains open, blocking other operations

## Affected Code

### 1. CancellationService.ts - Main Service

**File**: `src/services/cancellation/CancellationService.ts`

```typescript
export async function cancelBooking(input: CancelBookingInput): Promise<CancelBookingResult> {
  console.log('[CancellationService] cancelBooking called', {
    organizationId: input.organizationId,
    bookingId: input.bookingId,
    bookingIdType: typeof input.bookingId,
  });

  console.log('[CancellationService] Starting database transaction');

  try {
    const result = await db.transaction(async (tx) => {
      console.log('[CancellationService] Transaction started, fetching booking');

      // Fetch booking with organization (minimal query to avoid lock issues)
      const [bookingRow] = await tx
        .select({
          booking: bookingsSchema,
          organization: organizationsSchema,
        })
        .from(bookingsSchema)
        .innerJoin(organizationsSchema, eq(bookingsSchema.organizationId, organizationsSchema.id))
        .where(
          and(
            eq(bookingsSchema.id, input.bookingId),
            eq(bookingsSchema.organizationId, input.organizationId),
          )
        )
        .limit(1);

      console.log('[CancellationService] Booking query result', {
        found: Boolean(bookingRow),
        bookingId: input.bookingId,
        organizationId: input.organizationId,
      });

      if (!bookingRow) {
        throw new Error('Booking not found');
      }

      const { booking, organization } = bookingRow;

      // Validate booking can be cancelled
      if (booking.status === 'cancelled') {
        throw new Error('Booking is already cancelled');
      }

      if (['completed', 'checked_out'].includes(booking.status.toLowerCase())) {
        throw new Error('Cannot cancel a completed booking');
      }

      const now = new Date();
      const scheduledStart = booking.startsAt;

      // Evaluate cancellation policy
      const policyContext: PolicyContext = {
        organizationId: input.organizationId,
        businessCategory: organization.businessCategory,
        bookingType: booking.bookingType,
        scheduledStart,
        cancelledAt: now,
        totalAmount: parseFloat(booking.totalAmount || '0'),
        paidAmount: parseFloat(booking.paidAmount || '0'),
        currency: 'USD',
        cancellationType: input.cancellationType,
        metadata: booking.meta as Record<string, unknown>,
      };

      const policyResult = policyEngine.evaluateCancellationPolicy(policyContext);

      if (!policyResult.canCancel) {
        throw new Error(policyResult.reason || 'Cancellation is not allowed');
      }

      console.log('[CancellationService] Updating booking status to cancelled');

      // Log the exact SQL query for debugging
      const updateQuery = sql`
        UPDATE bookings
        SET status = 'cancelled',
            updated_at = ${now},
            updated_by = ${input.userId || null}
        WHERE id = ${input.bookingId}
          AND organization_id = ${input.organizationId}
      `;

      // Log the query with actual values for psql testing
      const userIdParam = input.userId || 'NULL';
      const nowISO = now.toISOString();
      console.log('[CancellationService] SQL Update Query:', {
        query: `UPDATE bookings SET status = 'cancelled', updated_at = '${nowISO}', updated_by = ${userIdParam === 'NULL' ? 'NULL' : `'${userIdParam}'`} WHERE id = ${input.bookingId} AND organization_id = ${input.organizationId};`,
        bookingId: input.bookingId,
        organizationId: input.organizationId,
        userId: input.userId,
        now: nowISO,
      });

      // THIS IS WHERE IT HANGS - The query never completes
      await tx.execute(updateQuery);

      console.log('[CancellationService] Booking status updated successfully');
      // ... rest of the code never executes
```

### 2. API Route Handler

**File**: `src/app/api/internal/bookings/[bookingCode]/cancel/route.ts`

```typescript
export async function POST(request: Request, context: RouteContext) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return fail('Unauthorized', 401);
    }

    const organization = await getOrganization();
    if (!organization) {
      return fail('Organization not found', 404);
    }

    const params = await context.params;
    const bookingCode = params.bookingCode;
    if (!bookingCode) {
      return fail('booking_code is required.', 400);
    }

    const payload = await request.json();
    const parsed = cancelRequestSchema.safeParse(payload);

    if (!parsed.success) {
      const message = parsed.error.issues.map(issue => issue.message).join('; ') || 'Validation error';
      return fail(message, 422, parsed.error.flatten());
    }

    // If the bookingCode is numeric, it's actually a bookingId
    const numericId = parseInt(bookingCode, 10);
    if (!isNaN(numericId) && String(numericId) === bookingCode) {
      console.log('[CancelBookingByCode] Detected numeric ID, using CancellationService', {
        bookingId: numericId,
        organizationId: organization.id,
      });

      console.log('[CancelBookingByCode] Calling cancelBooking service');

      // THIS CALL HANGS - cancelBooking never returns
      const result = await cancelBooking({
        organizationId: organization.id,
        bookingId: numericId,
        cancellationType: parsed.data.cancellation_type,
        reason: parsed.data.reason || null,
        notes: parsed.data.notes || null,
        userId,
      });

      console.log('[CancelBookingByCode] cancelBooking completed', {
        success: result.success,
        cancellationId: result.cancellationId,
      });
      // ... rest never executes
```

## Database Schema

### Bookings Table Definition

**File**: `migrations/schema.sql`

```sql
CREATE TABLE IF NOT EXISTS bookings (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL,
  customer_id INT NOT NULL,
  catalog_item_id INT NOT NULL,
  booking_type VARCHAR(20) NOT NULL,
  status VARCHAR(20) NOT NULL,
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  total_amount NUMERIC(12,2) DEFAULT 0.00 NOT NULL,
  paid_amount NUMERIC(12,2) DEFAULT 0.00 NOT NULL,
  balance_due NUMERIC(12,2) DEFAULT 0.00 NOT NULL,
  notes TEXT,
  meta JSONB DEFAULT '{}'::jsonb NOT NULL,
  staff_id INT,
  room_id INT,
  booking_code VARCHAR(50),
  created_by VARCHAR(255),
  updated_by VARCHAR(255),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
  CHECK (booking_type IN ('service','room')),
  CHECK (ends_at > starts_at),
  CHECK (total_amount >= 0),
  CHECK (paid_amount >= 0),
  CHECK (balance_due >= 0),
  CHECK ((booking_type = 'service') OR staff_id IS NULL),
  CHECK ((booking_type = 'room') OR room_id IS NULL),
  CHECK ((booking_type <> 'service') OR staff_id IS NOT NULL),
  CHECK ((booking_type <> 'room') OR room_id IS NOT NULL),
  CONSTRAINT bookings_balance_consistency CHECK (balance_due = (total_amount - paid_amount)),
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE,
  FOREIGN KEY (catalog_item_id) REFERENCES catalog_items(id) ON DELETE CASCADE,
  FOREIGN KEY (staff_id) REFERENCES staff(id) ON DELETE SET NULL
);

-- EXCLUDE constraints for preventing double-booking
ALTER TABLE bookings
  ADD CONSTRAINT bookings_staff_time_excl
    EXCLUDE USING gist (
      staff_id WITH =,
      tstzrange(starts_at, ends_at, '[)') WITH &&
    )
    WHERE (booking_type = 'service' AND staff_id IS NOT NULL);

ALTER TABLE bookings
  ADD CONSTRAINT bookings_room_time_excl
    EXCLUDE USING gist (
      room_id WITH =,
      tstzrange(starts_at, ends_at, '[)') WITH &&
    )
    WHERE (booking_type = 'room' AND room_id IS NOT NULL);

-- Trigger to auto-update updated_at
CREATE TRIGGER update_bookings_updated_at BEFORE UPDATE ON bookings
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
```

### Trigger Function

```sql
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
```

## Test Query That Hangs

When executed directly in psql, this query hangs indefinitely:

```sql
UPDATE bookings
SET status = 'cancelled',
    updated_at = '2025-12-13T05:16:57.996Z',
    updated_by = 'user_35D1qVmk47066kG8Qw46RHuQeXj'
WHERE id = 97
  AND organization_id = 1;
```

## Logs Showing Where It Hangs

```
[CancellationService] cancelBooking called { organizationId: 1, bookingId: 97, bookingIdType: 'number' }
[CancellationService] Starting database transaction
[CancellationService] Transaction started, fetching booking
[CancellationService] Booking query result { found: true, bookingId: 97, organizationId: 1 }
[CancellationService] Extracting booking data
[CancellationService] Validating booking status { status: 'pending' }
[CancellationService] Building policy context
[CancellationService] Evaluating cancellation policy
[CancellationService] Policy result { canCancel: true }
[CancellationService] Updating booking status to cancelled
[CancellationService] SQL Update Query: { query: "UPDATE bookings SET status = 'cancelled', ..." }
-- HANGS HERE - No further logs, query never completes
```

## What We've Tried

1. ✅ **Removed `for('update')` lock** - No change, still hangs
2. ✅ **Simplified SELECT query** - Reduced joins, still hangs
3. ✅ **Added extensive logging** - Confirmed it hangs at UPDATE
4. ✅ **Used raw SQL instead of Drizzle ORM** - Still hangs
5. ✅ **Tested in psql directly** - Confirmed database-level hang
6. ✅ **Removed manual `updatedAt` setting** - Still hangs
7. ✅ **Added `.returning()` clause** - Still hangs

## Solution Implemented

### 1. Add Transaction Timeouts (Fail Fast)

Added `lock_timeout` and `statement_timeout` to prevent infinite hangs:

```typescript
await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
await tx.execute(sql`SET LOCAL statement_timeout = '15s'`);
```

This ensures the API returns a clean error instead of hanging forever.

### 2. Add Blocking Diagnostics

Added logging to identify which transactions are blocking:

```typescript
const [blockingInfo] = await tx.execute(sql`
  SELECT pg_blocking_pids(pg_backend_pid()) AS blocking_pids
`);
```

### 3. Proper Error Handling

Added specific handling for lock timeout errors with user-friendly messages.

### 4. Transaction Scope Best Practices

- Keep transactions minimal (only DB operations)
- Don't call external services inside transactions
- Don't await long tasks (emails, webhooks) inside transactions
- Ensure all errors properly rollback transactions

## Root Cause (Confirmed)

### Primary Cause: Lock Held by Another Transaction

**Most Likely**: Another open transaction already touched `bookings.id = 97` and is holding a lock. Typical culprits:

1. **"Idle in Transaction" State**: A previous request did `SELECT ... FOR UPDATE` (or updated the booking) and never committed/rolled back due to:
   - An exception being swallowed
   - A missing `await` causing early return
   - A streaming response / long-running work inside a transaction
   - A UI/API handler timing out while the DB transaction stays open

2. **Background Job / Webhook**: A payment flow or webhook handler that updates the same booking row and is stuck

3. **Concurrent Operations**: Multiple requests trying to update the same booking simultaneously

**Why It Hangs**: When the cancellation UPDATE runs, Postgres tries to take a row lock on booking 97 and waits indefinitely for the other transaction to release its lock.

### Why EXCLUDE Constraints Are NOT the Cause

- We're only updating `status`, `updated_at`, `updated_by` - columns that don't affect exclusion constraints
- Postgres can often do a HOT (Heap-Only Tuple) update when only non-index columns change
- EXCLUDE constraints only re-check when `staff_id`, `room_id`, `starts_at`, or `ends_at` change
- The lock output shows an `ExclusiveLock` on a tuple, not a GiST index lock

## Working Alternative Implementation

**File**: `src/services/bookings.ts` - `cancelBookingByCode` function

This function works correctly and uses a similar pattern:

```typescript
export async function cancelBookingByCode(
  organizationId: number,
  bookingCode: string,
  payload: CancelBookingInput,
) {
  return db.transaction(async (tx) => {
    const row = await fetchBookingWithRelations(
      organizationId,
      bookingCode,
      tx as unknown as DBClient,
    );
    if (!row) {
      throw new Error('Booking not found.');
    }

    if (row.status === 'cancelled') {
      throw new Error('Booking is already cancelled.');
    }

    const meta = normalizeMeta(row.meta);
    const now = new Date();

    // THIS UPDATE WORKS - Same pattern, different context
    await tx
      .update(bookingsSchema)
      .set({
        status: 'cancelled',
        updatedAt: now,
      })
      .where(eq(bookingsSchema.id, row.id));

    const cancellations = await tx
      .insert(cancellationsSchema)
      .values({
        organizationId,
        bookingType: row.bookingType,
        bookingId: row.id,
        cancellationType: payload.cancellationType,
        reason: payload.reason ?? null,
        notes: payload.notes ?? null,
        cancelledAt: now,
      })
      .returning();

    // ... rest of function
  });
}
```

**Key Differences**:
- Uses `fetchBookingWithRelations` helper instead of direct query
- Doesn't set `updatedBy` field
- Uses different transaction context

## Database Connection Setup

**File**: `src/libs/DB.ts`

```typescript
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

let connection: Pool;
let db: ReturnType<typeof drizzle>;

const pgConfig = {
  host: process.env.DB_HOST || 'localhost',
  port: Number.parseInt(process.env.DB_PORT || '5432'),
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'dialogcart',
  ssl: process.env.DB_SSL === 'true'
    ? { rejectUnauthorized: false }
    : false,
};

// Development mode - use connection pooling
const global = globalThis as unknown as {
  connection: Pool;
  db: ReturnType<typeof drizzle>;
};

if (!global.connection) {
  global.connection = new Pool({
    ...pgConfig,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 30000,
  });

  global.db = drizzle(global.connection, { schema });
}

connection = global.connection;
db = global.db;
```

## Request for Evaluation

**Question**: Why does the UPDATE query hang when executed both in application code and directly in psql?

**Specific Areas to Investigate**:

1. **EXCLUDE Constraints**: Do the GIST-based EXCLUDE constraints cause deadlocks when updating status?
2. **Transaction Isolation**: Is there a transaction isolation level issue?
3. **Lock Escalation**: Are row-level locks escalating to table-level locks?
4. **Constraint Re-evaluation**: Does PostgreSQL re-check EXCLUDE constraints even when only `status` changes?
5. **Index Locking**: Are GIST index operations blocking the UPDATE?

**Expected Behavior**: The UPDATE should complete immediately, updating only the `status`, `updated_at`, and `updated_by` fields.

**Actual Behavior**: The UPDATE query hangs indefinitely, never completing or throwing an error.

## Diagnostic Queries to Run

### 1. Find the Blocked Session and Who is Blocking It

```sql
SELECT
  a.pid,
  a.usename,
  a.state,
  a.wait_event_type,
  a.wait_event,
  a.xact_start,
  a.query_start,
  now() - a.query_start AS running_for,
  pg_blocking_pids(a.pid) AS blocking_pids,
  a.query
FROM pg_stat_activity a
WHERE a.datname = current_database()
  AND a.query ILIKE '%UPDATE bookings%'
ORDER BY a.query_start;
```

### 2. Show the Blocking Queries (The Real Culprit)

```sql
SELECT
  b.pid,
  b.usename,
  b.state,
  b.wait_event_type,
  b.wait_event,
  b.xact_start,
  b.query_start,
  now() - b.xact_start AS xact_age,
  b.query
FROM pg_stat_activity b
WHERE b.pid = ANY (
  SELECT unnest(pg_blocking_pids(a.pid))
  FROM pg_stat_activity a
  WHERE a.query ILIKE '%UPDATE bookings%'
);
```

### 3. Check for "Idle in Transaction" Sessions (Most Common Cause)

```sql
SELECT pid, usename, state, xact_start, now() - xact_start AS xact_age, query
FROM pg_stat_activity
WHERE state = 'idle in transaction'
ORDER BY xact_start;
```

**If you see a session stuck "idle in transaction" for minutes → that session is holding the lock.**

### 4. Kill Blocking Transactions (If Needed)

```sql
-- First, identify the blocking PID from queries above, then:
SELECT pg_terminate_backend(<blocking_pid>);
```

## Additional Context

- **Database**: PostgreSQL
- **ORM**: Drizzle ORM
- **Node.js Version**: (not specified, but using Next.js 15.5.6)
- **Booking Status**: Currently `'pending'`, trying to change to `'cancelled'`
- **Booking ID**: 97
- **Organization ID**: 1

## Solution Implementation

### Code Changes Made

**File**: `src/services/cancellation/CancellationService.ts`

1. **Added Transaction Timeouts** (at start of transaction):
```typescript
await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
await tx.execute(sql`SET LOCAL statement_timeout = '15s'`);
```

2. **Added Blocking Diagnostics** (before UPDATE):
```typescript
const blockingResult = await tx.execute(sql`
  SELECT pg_blocking_pids(pg_backend_pid()) AS blocking_pids
`);
const blockingPids = (blockingResult as any).rows?.[0]?.blocking_pids || [];
```

3. **Improved Error Handling** (catch block):
```typescript
if (error?.code === '55P03' || error?.message?.includes('lock timeout')) {
  // Log idle transactions for diagnostics
  const blockingResult = await db.execute(sql`...`);
  const idleTransactions = (blockingResult as any).rows?.[0]?.idle_transactions;
  // Return user-friendly error message
  throw new Error(`Could not cancel booking: Another operation is in progress. Please try again in a moment.`);
}
```

### Benefits

- **Fail Fast**: Instead of hanging forever, the API returns an error after 2 seconds
- **User-Friendly**: Clear error message instead of infinite spinner
- **Diagnostic Data**: Logs identify which transactions are blocking
- **No Breaking Changes**: Existing functionality preserved, just adds timeout protection

### Root Cause Identified ✅

**Diagnostics successfully identified the blocker:**

```
Lock timeout - Idle transactions: [
  {
    pid: 27730,
    usename: 'testuser',
    state: 'idle in transaction',
    xact_start: '2025-12-13T04:55:01.576649+00:00',
    query_start: '2025-12-13T04:55:01.717573+00:00',
    query: 'insert into "cancellations" ...'
  }
]
```

**Analysis**: PID 27730 has been idle in transaction since `2025-12-13T04:55:01`, attempting to insert into `cancellations` table. This transaction is holding a lock on the `bookings` table, preventing the UPDATE from completing.

### Immediate Fix

**⚠️ ACTION REQUIRED: Kill the blocking transaction**

The same blocking transaction (PID 27730) is still active. You must kill it before cancellation will work:

```sql
SELECT pg_terminate_backend(27730);
```

**After killing it:**
1. Verify it's gone: `SELECT pid FROM pg_stat_activity WHERE pid = 27730;` (should return no rows)
2. Try canceling booking #97 again - it should work immediately

**Helper scripts:**
- `scripts/kill-idle-transactions.sql` - Find and kill idle transactions
- `scripts/fix-blocking-transaction.md` - Quick reference guide

### Next Steps for Prevention

1. ✅ **Kill Blocking Transaction**: Terminate PID 27730 to unblock current operations
2. **Audit All Transactions**: Find and fix any other "idle in transaction" sessions
3. **Add Timeouts Everywhere**: Apply same pattern to other critical transactions
4. **Monitor Blocking**: Set up alerts for lock timeouts
5. **Review Transaction Scope**: Ensure no long-running operations inside transactions
6. **Fix Root Cause**: Identify why the cancellation insert transaction never completed (likely an unhandled error or missing commit/rollback)

## Related Files

- `src/services/cancellation/CancellationService.ts` - Main service (fixed with timeouts)
- `src/services/bookings.ts` - Alternative implementation (works)
- `src/app/api/internal/bookings/[bookingCode]/cancel/route.ts` - API route
- `migrations/schema.sql` - Database schema
- `src/libs/DB.ts` - Database connection setup
