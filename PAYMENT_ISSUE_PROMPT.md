```
# Payment Display Issue - AI Analysis Request

## Problem Description

A $300 Stripe payment appears in the Edit Booking drawer for every booking, even though:
1. The backend query correctly filters payments by `bookingId`
2. Each booking has its own separate $300 Stripe payment record in the database
3. The logs show 28 different $300 Stripe payments, each with a different `bookingId` and `stripePaymentIntentId`

**User's observation:** "That payment tables with $300 should only display payments collected for the booking. Some are collected as cash, bank transfer etc. They are NOT automated payments processed through stripe."

**Evidence from logs:**
- Payment ID 15 with `bookingId: 31` and `stripePaymentIntentId: 'pi_4c888e709383475aa58fcac6'` appears for booking 31
- But the user reports seeing a $300 Stripe payment for ALL bookings
- Database query shows 28 separate $300 Stripe payments exist (one per booking)

## Relevant Code Sections

### 1. Backend Payment Query (`src/app/actions/dashboard.ts` lines 2997-3150)

```typescript
export async function getBookingPayments(bookingId: number) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    // Verify booking belongs to organization
    const [booking] = await db
      .select({ id: bookingsSchema.id, status: bookingsSchema.status })
      .from(bookingsSchema)
      .where(
        and(
          eq(bookingsSchema.id, bookingId),
          eq(bookingsSchema.organizationId, organization.id),
        ),
      )
      .limit(1);

    if (!booking) {
      return { success: false, error: 'Booking not found' };
    }

    // Fetch all payments for this booking, ordered by date
    const payments = await db
      .select({
        id: paymentsSchema.id,
        amount: paymentsSchema.amount,
        amountMinor: paymentsSchema.amountMinor,
        currency: paymentsSchema.currency,
        paymentMethod: paymentsSchema.paymentMethod,
        paymentDate: paymentsSchema.paymentDate,
        reference: paymentsSchema.reference,
        status: paymentsSchema.status,
        raw: paymentsSchema.raw,
        notes: paymentsSchema.notes,
        createdAt: paymentsSchema.createdAt,
        createdBy: paymentsSchema.createdBy,
        updatedBy: paymentsSchema.updatedBy,
        bookingId: paymentsSchema.bookingId,
        stripePaymentIntentId: paymentsSchema.stripePaymentIntentId,
      })
      .from(paymentsSchema)
      .where(
        and(
          eq(paymentsSchema.organizationId, organization.id),
          eq(paymentsSchema.bookingId, bookingId), // ✅ Correctly filters by bookingId
        ),
      )
      .orderBy(paymentsSchema.paymentDate);

    // Parse amounts and format for frontend
    const formattedPayments = payments.map(payment => ({
      id: payment.id,
      amount: parseNumeric(payment.amount),
      amountMinor: payment.amountMinor,
      currency: payment.currency || 'USD',
      paymentMethod: payment.paymentMethod || 'offline',
      paymentDate: payment.paymentDate,
      reference: payment.reference || null,
      status: payment.status || 'succeeded',
      source: (payment.raw as any)?.source || null,
      reversedPaymentId: (payment.raw as any)?.reversed_payment_id || null,
      notes: payment.notes || null,
      createdAt: payment.createdAt,
      createdBy: payment.createdBy || null,
      updatedBy: payment.updatedBy || null,
    }));

    return {
      success: true,
      data: formattedPayments,
    };
  } catch (error) {
    console.error('Error fetching booking payments:', error);
    return { success: false, error: 'Failed to fetch payments' };
  }
}
```

### 2. Frontend Payment Fetching (`src/features/business-dashboard/components/EditBookingDrawer.tsx` lines 165-238)

```typescript
// Payments history state
const [payments, setPayments] = useState<Array<{
  id: number;
  amount: number;
  paymentMethod: string;
  paymentDate: Date;
  source: string | null;
  notes: string | null;
  reversedPaymentId: number | null;
  createdBy: string | null;
  updatedBy: string | null;
  createdAt: Date;
}>>([]);

// Fetch payments when drawer opens or booking changes
const fetchPayments = useCallback(async () => {
  if (!booking || !isOpen) return;
  
  setIsLoadingPayments(true);
  try {
    const result = await getBookingPayments(booking.bookingId); // ✅ Passes booking.bookingId
    if (result.success && result.data) {
      const paymentsData = result.data.map(p => ({
        id: p.id,
        amount: p.amount,
        paymentMethod: p.paymentMethod,
        paymentDate: p.paymentDate instanceof Date ? p.paymentDate : new Date(p.paymentDate),
        source: p.source,
        notes: p.notes,
        reversedPaymentId: p.reversedPaymentId,
        createdBy: p.createdBy || null,
        updatedBy: p.updatedBy || null,
        createdAt: p.createdAt instanceof Date ? p.createdAt : new Date(p.createdAt),
      }));
      setPayments(paymentsData); // ✅ Sets payments state
      
      // Fetch user names for audit trail...
    }
  } catch (error) {
    console.error('Error fetching payments:', error);
  } finally {
    setIsLoadingPayments(false);
  }
}, [booking, isOpen]);

useEffect(() => {
  // Clear payments when booking changes to prevent stale data
  setPayments([]); // ✅ Clears payments before fetching
  fetchPayments();
}, [fetchPayments, booking?.bookingId, isOpen]);
```

### 3. Frontend Payment Display (`src/features/business-dashboard/components/EditBookingDrawer.tsx` lines 960-1050)

```typescript
{payments.map((payment) => {
  const isReversal = payment.amount < 0 
    || payment.paymentMethod === 'reversal' 
    || payment.reversedPaymentId !== null;
  
  const hasBeenReversed = payments.some(p => p.reversedPaymentId === payment.id);
  
  const canReverse = !isReversal 
    && payment.amount > 0 
    && booking.status !== 'cancelled'
    && !hasBeenReversed;
  
  return (
    <div key={payment.id} className="flex items-center justify-between...">
      <div className="flex-1 space-y-1">
        <div className="flex items-center justify-between">
          <span className="text-sm font-medium">
            {formatCurrency(Math.abs(payment.amount))}
          </span>
          <span className="text-xs text-muted-foreground">
            {payment.paymentDate.toLocaleDateString()} {payment.paymentDate.toLocaleTimeString()}
          </span>
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="capitalize">{payment.paymentMethod || 'Offline'}</span>
        </div>
      </div>
      {canReverse && (
        <Button onClick={() => { /* reverse payment */ }}>
          Reverse
        </Button>
      )}
    </div>
  );
})}
```

### 4. Database Schema (`src/models/Schema.ts` lines 417-449)

```typescript
export const paymentsSchema = pgTable('payments', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id').notNull(),
  bookingType: varchar('booking_type', { length: 20 }).notNull(),
  bookingId: integer('booking_id').notNull(), // ✅ NOT NULL constraint
  amount: numeric('amount', { precision: 10, scale: 2 }).notNull(),
  paymentMethod: varchar('payment_method', { length: 50 }),
  stripePaymentIntentId: varchar('stripe_payment_intent_id', { length: 255 }),
  raw: jsonb('raw').$type<Record<string, unknown>>().default(sql`'{}'::jsonb`).notNull(),
  // ... other fields
}, (table) => {
  return {
    bookingIdx: index('payments_booking_idx').on(table.bookingType, table.bookingId),
    uniqueStripe: uniqueIndex('payments_unique_stripe_intent').on(
      table.organizationId,
      table.bookingType,
      table.bookingId,
      table.stripePaymentIntentId,
    ),
  };
});
```

## Log Evidence

```
[getBookingPayments] Payment query result: {
  requestedBookingId: 31,
  paymentCount: 1,
  payments: [
    {
      id: 15,
      amount: '300.00',
      bookingId: 31, // ✅ Correct bookingId
      paymentMethod: 'stripe',
      stripePaymentIntentId: 'pi_4c888e709383475aa58fcac6'
    }
  ]
}

[getBookingPayments] Found multiple $300 Stripe payments for different bookings: {
  amount: '300.00',
  similarPayments: [
    { paymentId: 1, bookingId: 3, stripePaymentIntentId: 'pi_d2cd13d812604c4caa8702bf' },
    { paymentId: 2, bookingId: 5, stripePaymentIntentId: 'pi_d24ebcb319454411a7cf0edf' },
    { paymentId: 15, bookingId: 31, stripePaymentIntentId: 'pi_4c888e709383475aa58fcac6' },
    // ... 25 more payments, each with different bookingId and stripePaymentIntentId
  ]
}
```

## Questions for Analysis

1. **Why would the same $300 Stripe payment appear for all bookings if:**
   - The backend query correctly filters by `bookingId`?
   - Each booking has its own separate payment record in the database?
   - The frontend calls `getBookingPayments(booking.bookingId)` with the correct ID?

2. **What could cause the frontend to display the same payment for all bookings?**
   - React state caching issue?
   - `useCallback` dependency problem?
   - `useEffect` not triggering on booking change?
   - Component re-rendering issue?

3. **Is there a race condition or timing issue?**
   - Could payments state be set before the booking changes?
   - Could the drawer be showing stale payment data?

4. **Should we be filtering out Stripe webhook payments?**
   - The user says these are "NOT automated payments processed through stripe"
   - But they want to see manual payments (cash, bank transfer, etc.)
   - Should we exclude payments where `raw->>'source' = 'stripe_webhook'`?

5. **What debugging steps would you recommend?**
   - How to verify the frontend is calling the API with the correct `bookingId`?
   - How to verify the payments state is being updated correctly?
   - How to identify if there's a React state management issue?

## Request

Please analyze this issue and provide:
1. Likely root cause(s)
2. Recommended fixes
3. Additional debugging steps
4. Best practices to prevent this type of issue
```
