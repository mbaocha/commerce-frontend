# Payment Persistence Architecture - Complete Explanation

## Overview: Two-Layer Storage System

The system uses a **dual-layer approach** to track payments:

1. **Bookings Table** - Stores aggregated payment totals (for fast reads)
2. **Payments Table** - Stores individual transaction records (for audit trail)

---

## Layer 1: Bookings Table (Aggregated State)

The `bookings` table stores aggregated payment totals:

```typescript
// From Schema.ts
bookingsSchema = {
  totalAmount: numeric('total_amount'),      // Total booking price
  paidAmount: numeric('paid_amount'),        // Sum of all payments received
  balanceDue: numeric('balance_due'),        // Calculated: totalAmount - paidAmount
}
```

**These fields are updated whenever a payment is recorded.**

---

## Layer 2: Payments Table (Transaction Log)

The `payments` table stores individual payment transactions:

```typescript
// From Schema.ts
paymentsSchema = {
  bookingId: integer('booking_id'),          // Links to booking
  bookingType: varchar('booking_type'),     // 'service' or 'room'
  amount: numeric('amount'),                 // Payment amount
  amountMinor: bigint('amount_minor'),       // Amount in cents
  paymentMethod: varchar('payment_method'),  // 'cash', 'offline', etc.
  paymentDate: timestamp('payment_date'),   // When payment was received
  reference: varchar('reference'),           // Unique reference (e.g., "CHECKIN-123-...")
  status: varchar('status'),                 // 'succeeded', 'pending', etc.
  notes: text('notes'),                     // Optional notes
  raw: jsonb('raw'),                         // Metadata (e.g., { source: 'check_in_payment' })
}
```

**Each payment creates a NEW row** - this provides a complete audit trail.

---

## Payment Flow by Stage

### 1. Booking Creation (`createManualBooking`)

**When a booking is created:**

**Step 1: Calculate totals**
```typescript
const totalAmount = Number(payload.totalPrice.toFixed(2));
const paidAmount = Number(payload.amountPaid.toFixed(2));
const balanceDue = Math.max(0, totalAmount - paidAmount);
```

**Step 2: Create booking record**
```typescript
await db.insert(bookingsSchema).values({
  totalAmount: totalAmount.toFixed(2),
  paidAmount: paidAmount.toFixed(2),      // Initial payment if any
  balanceDue: balanceDue.toFixed(2),
  // ... other fields
});
```

**Step 3: Create payment record (if payment collected)**
```typescript
if (paidAmount > 0) {
  await db.insert(paymentsSchema).values({
    bookingId: booking.id,
    amount: paidAmount.toFixed(2),
    paymentMethod: 'cash',
    reference: `MANUAL-${booking.id}`,
    raw: { source: 'manual_booking' },
    notes: 'Payment collected during manual booking creation',
  });
}
```

**Result:**
- `bookings.paidAmount` = initial payment (if any)
- `bookings.balanceDue` = total - paid
- `payments` table has 1 row (if payment was collected)

---

### 2. Check-In Payment (`recordCheckInPayment`)

**When payment is collected during check-in:**

**Step 1: Validate and calculate**
```typescript
const currentPaid = parseNumeric(booking.paidAmount);
const paymentAmount = Number(amount);
const newPaidAmount = currentPaid + paymentAmount;
const newBalanceDue = Math.max(0, totalAmount - newPaidAmount);
```

**Step 2: Update booking totals**
```typescript
await db.update(bookingsSchema).set({
  paidAmount: newPaidAmount.toFixed(2),     // Increment paid amount
  balanceDue: newBalanceDue.toFixed(2),     // Recalculate balance
});
```

**Step 3: Create payment record**
```typescript
await db.insert(paymentsSchema).values({
  bookingId,
  amount: paymentAmount.toFixed(2),
  paymentMethod: 'offline',                 // All check-in payments are offline
  reference: `CHECKIN-${bookingId}-${Date.now()}`,
  raw: { source: 'check_in_payment' },
  notes: notes?.trim() || 'Payment collected during check-in',
});
```

**Result:**
- `bookings.paidAmount` increases by payment amount
- `bookings.balanceDue` decreases by payment amount
- `payments` table gets a new row with `source: 'check_in_payment'`

---

### 3. Check-Out Payment (`recordCheckOutPayment`)

**When payment is collected during check-out:**

**Step 1: Validate and calculate (same as check-in)**
```typescript
const currentPaid = parseNumeric(booking.paidAmount);
const paymentAmount = Number(amount);
const newPaidAmount = currentPaid + paymentAmount;
const newBalanceDue = Math.max(0, totalAmount - newPaidAmount);
```

**Step 2: Update booking totals**
```typescript
await db.update(bookingsSchema).set({
  paidAmount: newPaidAmount.toFixed(2),
  balanceDue: newBalanceDue.toFixed(2),
});
```

**Step 3: Create payment record**
```typescript
await db.insert(paymentsSchema).values({
  bookingId,
  amount: paymentAmount.toFixed(2),
  paymentMethod: paymentMethod || 'offline',  // Can specify method
  reference: `CHECKOUT-${bookingId}-${Date.now()}`,
  raw: { source: 'checkout_payment' },
  notes: notes?.trim() || 'Payment collected during checkout',
});
```

**Result:**
- `bookings.paidAmount` increases by payment amount
- `bookings.balanceDue` decreases by payment amount
- `payments` table gets a new row with `source: 'checkout_payment'`

---

### 4. Booking Edit (`updateBooking`)

**When editing a booking and changing `amountPaid`:**

**Step 1: Calculate difference**
```typescript
const paymentDiff = paidAmount - parseNumeric(booking.paidAmount);
```

**Step 2: Update booking totals**
```typescript
await db.update(bookingsSchema).set({
  paidAmount: paidAmount.toFixed(2),
  balanceDue: balanceDue.toFixed(2),
});
```

**Step 3: Create payment record (only if increased)**
```typescript
if (paymentDiff > 0) {
  await db.insert(paymentsSchema).values({
    bookingId,
    amount: paymentDiff.toFixed(2),         // Only the difference
    reference: `EDIT-${bookingId}-${Date.now()}`,
    raw: { source: 'booking_edit' },
    notes: 'Payment updated during booking edit',
  });
}
```

**Result:**
- `bookings.paidAmount` updated to new value
- `bookings.balanceDue` recalculated
- `payments` table gets a new row only if payment increased

---

## Design Principles

### 1. Dual Storage
- **Bookings table**: Fast reads for current totals
- **Payments table**: Complete audit trail

### 2. Incremental Updates
- Payments are **added**, not replaced
- `bookings.paidAmount` is **cumulative**
- Each payment creates a **new** `payments` row

### 3. Source Tracking
- Each payment record includes `raw.source`:
  - `'manual_booking'` - Initial payment at booking
  - `'check_in_payment'` - Payment during check-in
  - `'checkout_payment'` - Payment during check-out
  - `'booking_edit'` - Payment added via edit

### 4. Reference Generation
- Unique references per payment:
  - `MANUAL-{bookingId}`
  - `CHECKIN-{bookingId}-{timestamp}`
  - `CHECKOUT-{bookingId}-{timestamp}`
  - `EDIT-{bookingId}-{timestamp}`

### 5. Validation
- Payment amount cannot exceed `balanceDue`
- Only positive amounts allowed
- Status checks (e.g., check-out payments only for `checked_in` bookings)

---

## Example Flow

**Scenario:** Booking $450, $200 at booking, $150 at check-in, $100 at check-out

**1. Booking created:**
- `bookings`: `paidAmount = 200`, `balanceDue = 250`
- `payments`: 1 row ($200, `MANUAL-123`)

**2. Check-in payment ($150):**
- `bookings`: `paidAmount = 350`, `balanceDue = 100`
- `payments`: 2 rows (original + $150, `CHECKIN-123-...`)

**3. Check-out payment ($100):**
- `bookings`: `paidAmount = 450`, `balanceDue = 0`
- `payments`: 3 rows (original + check-in + $100, `CHECKOUT-123-...`)

---

## Benefits

1. **Audit Trail**: Every payment is recorded individually
2. **Reconciliation**: Can verify `bookings.paidAmount` = sum of `payments.amount` for a booking
3. **Reporting**: Analyze payments by source, date, method
4. **Recovery**: Can rebuild totals from `payments` if needed
5. **Transparency**: Clear source tracking for each payment

---

## Database Schema Reference

### Bookings Table Fields
```typescript
bookingsSchema = {
  totalAmount: numeric('total_amount'),      // Total booking price
  paidAmount: numeric('paid_amount'),        // Sum of all payments received
  balanceDue: numeric('balance_due'),        // Calculated: totalAmount - paidAmount
}
```

### Payments Table Fields
```typescript
paymentsSchema = {
  id: serial('id'),                          // Primary key
  organizationId: integer('organization_id'), // Organization reference
  bookingId: integer('booking_id'),          // Links to booking
  bookingType: varchar('booking_type'),     // 'service' or 'room'
  amount: numeric('amount'),                 // Payment amount
  amountMinor: bigint('amount_minor'),       // Amount in cents
  currency: varchar('currency'),             // 'USD', etc.
  paymentMethod: varchar('payment_method'),  // 'cash', 'offline', etc.
  paymentDate: timestamp('payment_date'),   // When payment was received
  reference: varchar('reference'),           // Unique reference
  status: varchar('status'),                 // 'succeeded', 'pending', etc.
  notes: text('notes'),                     // Optional notes
  raw: jsonb('raw'),                         // Metadata (source, etc.)
  createdAt: timestamp('created_at'),
  updatedAt: timestamp('updated_at'),
}
```

---

## Key Functions Reference

### createManualBooking
- Creates booking with initial `paidAmount`
- Creates payment record if `paidAmount > 0`
- Reference: `MANUAL-{bookingId}`

### recordCheckInPayment
- Updates `bookings.paidAmount` and `balanceDue`
- Creates payment record
- Reference: `CHECKIN-{bookingId}-{timestamp}`
- Payment method: `'offline'`

### recordCheckOutPayment
- Updates `bookings.paidAmount` and `balanceDue`
- Creates payment record
- Reference: `CHECKOUT-{bookingId}-{timestamp}`
- Payment method: Can be specified (defaults to `'offline'`)

### updateBooking
- Updates `bookings.paidAmount` if changed
- Creates payment record only if payment increased
- Reference: `EDIT-{bookingId}-{timestamp}`

---

## Important Notes

1. **All payments are cumulative** - `bookings.paidAmount` is the sum of all payments
2. **Each payment is immutable** - Once created, payment records are not modified
3. **Balance is always recalculated** - `balanceDue = totalAmount - paidAmount`
4. **Validation prevents overpayment** - Payment cannot exceed `balanceDue`
5. **Source tracking** - Every payment has `raw.source` indicating where it came from

