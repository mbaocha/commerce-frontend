# Universal Cancellation & Refund Workflow

> Historical dashboard implementation reference. The approved canonical service workflow now requires Commerce to initiate policy-eligible refunds after explicitly authorized cancellation. The policy supplies advance authorization. Operator selection is for discretionary refunds and overrides. The examples below describe the earlier implementation and do not specify future acceptance. [Current proposal and acceptance](../../dialogcart/.agents/skills/refund-stabilization/journeys.md#implementation-proposal)

## Overview

This document describes the universal cancellation and refund workflow for DialogCart's business dashboard. The system is designed to work across all business types (salons, clinics, spas, barbershops, hotels, etc.) without modification.

## Architecture

### Core Principles

1. **Universal Booking Model**: All businesses use the same booking schema with business-specific data stored in metadata
2. **Policy-Driven**: Business-specific rules are handled via pluggable policy modules
3. **Separation of Concerns**: Cancellation commit and refund execution have separate outcomes
4. **Payment-Based Refunds**: Refunds are based on payments, not booking type

### Components

#### 1. Universal Booking Model (`src/types/booking.ts`)

Defines a shared booking schema usable by all businesses:
- `bookingId`, `customerId`, `serviceId`
- `scheduledStart`, `scheduledEnd`
- `status`, `pricing`, `metadata`

Hotel-specific fields (room type, nights, check-in/out) are stored in `metadata`, not as required fields.

#### 2. Policy Engine (`src/services/policy/PolicyEngine.ts`)

Modular policy system that resolves cancellation and refund rules based on business type:
- Plugins register per business category (hotel, salon, clinic, spa, etc.)
- Default plugin provides fallback behavior
- Policies evaluate independently without changing core logic

**Policy Plugins:**
- `DefaultPolicyPlugin`: Fallback for any business type
- `HotelPolicyPlugin`: Hotel-specific policies (48-hour cancellation window)
- `SalonPolicyPlugin`: Salon-specific policies (24-hour cancellation window)

**Adding a New Policy Plugin:**

```typescript
// src/services/policy/plugins/ClinicPolicyPlugin.ts
export const clinicPolicyPlugin: PolicyPlugin = {
  businessCategory: 'clinic',
  evaluateCancellationPolicy(context: PolicyContext): CancellationPolicyResult {
    // Clinic-specific logic
  },
  evaluateRefundPolicy(context: RefundContext): RefundPolicyResult {
    // Clinic-specific logic
  },
};

// Register in src/services/policy/plugins/index.ts
policyEngine.registerPlugin(clinicPolicyPlugin);
```

#### 3. Cancellation Service (`src/services/cancellation/CancellationService.ts`)

Standalone cancellation engine:
- Works for any booking type without special-case branching
- Updates booking status → `cancelled`
- Logs audit trail entry
- Sends WhatsApp notifications
- Applies business-specific policies via PolicyEngine
- **Legacy behavior.** This dashboard service did not initiate refunds. The approved target requires Commerce to commit the obligation with cancellation and execute the refund after commit. Implementation and verification are pending.

**Usage:**

```typescript
import { cancelBooking } from '@/services/cancellation/CancellationService';

const result = await cancelBooking({
  organizationId: 1,
  bookingId: 123,
  cancellationType: 'cancelled',
  reason: 'Customer requested',
  notes: 'Customer called to cancel',
  userId: 'user_123',
});
```

#### 4. Refund Service (`src/services/refund/RefundService.ts`)

Standalone refund engine:
- Refunds based on payments, not booking type
- Supports full and partial refunds
- Handles multi-payment scenarios
- Supports Stripe automatic refunds and manual refunds (cash, POS, transfer)
- Logs audit entries
- Sends WhatsApp confirmations
- Does not rely on hotel concepts

**Usage:**

```typescript
import { processRefund } from '@/services/refund/RefundService';

const result = await processRefund({
  organizationId: 1,
  cancellationId: 456,
  refundAmount: 100.00,
  refundCurrency: 'USD',
  refundMethod: 'stripe_automatic',
  notes: 'Full refund per policy',
  userId: 'user_123',
});
```

#### 5. Audit Service (`src/services/audit/AuditService.ts`)

Logs all cancellation and refund actions:
- `booking_cancelled`: When a booking is cancelled
- `booking_refunded`: When a refund is initiated
- `refund_processed`: When a refund is successfully processed
- `refund_failed`: When a refund fails

#### 6. WhatsApp Notification Service (`src/services/notifications/WhatsAppNotificationService.ts`)

Sends WhatsApp notifications for:
- Cancellation confirmations (with refund policy info)
- Refund confirmations (with refund amount and method)

Supports demo mode and Twilio integration.

## API Routes

### Cancellation

**POST** `/api/internal/bookings/[bookingId]/cancel`
- Cancels a booking
- Returns cancellation details and refund policy

**GET** `/api/internal/bookings/[bookingId]/cancel/quote`
- Preview cancellation policy without cancelling
- Returns refund policy information

### Refund

**POST** `/api/internal/cancellations/[cancellationId]/refund`
- Processes a refund
- Supports Stripe automatic/manual and manual methods

**GET** `/api/internal/cancellations/[cancellationId]/refund/quote`
- Preview refund policy without processing
- Returns refundable amount and policy

## UI Components

### CancellationModal (`src/features/business-dashboard/components/CancellationModal.tsx`)

Universal cancellation UI that:
- Shows booking summary
- Displays cancellation policy (refund type, percentage)
- Allows selection of cancellation type (cancelled, no_show, rescheduled)
- Collects reason and notes
- Calls cancellation API

**Usage:**

```tsx
<CancellationModal
  isOpen={isOpen}
  booking={booking}
  onClose={() => setIsOpen(false)}
  onSuccess={() => {
    // Refresh bookings list
  }}
/>;
```

### RefundModal (`src/features/business-dashboard/components/RefundModal.tsx`)

Universal refund UI that:
- Shows payment summary
- Displays refund policy (refundable amount, percentage)
- Allows selection of refund amount (full, partial, custom)
- Supports multiple refund methods (Stripe, cash, POS, transfer, etc.)
- Calls refund API

**Usage:**

```tsx
<RefundModal
  isOpen={isOpen}
  cancellationId={cancellationId}
  bookingCode={bookingCode}
  payments={payments}
  onClose={() => setIsOpen(false)}
  onSuccess={() => {
    // Refresh refund queue
  }}
/>;
```

## Database Schema

### Audit Logs Table

```sql
CREATE TABLE audit_logs (
  id SERIAL PRIMARY KEY,
  organization_id INT NOT NULL,
  action VARCHAR(50) NOT NULL,
  entity_type VARCHAR(20) NOT NULL,
  entity_id INT NOT NULL,
  user_id VARCHAR(255),
  metadata JSONB DEFAULT '{}'::jsonb NOT NULL,
  description TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);
```

### Cancellations Table (Existing)

The `cancellations` table already supports multiple booking types:
- `booking_type`: 'service' | 'room'
- `refund_status`: 'not_applicable' | 'pending' | 'processed' | 'failed'
- `refund_amount`, `refund_amount_minor`, `refund_currency`
- `processor_ref`: Stripe refund ID or manual reference

## Workflow Diagrams

### Cancellation Flow

```
1. User clicks "Cancel Booking"
   ↓
2. UI calls GET /api/internal/bookings/[bookingId]/cancel/quote
   ↓
3. CancellationService.getCancellationQuote()
   - Fetches booking
   - Evaluates policy via PolicyEngine
   - Returns refund policy
   ↓
4. UI displays cancellation modal with policy info
   ↓
5. User confirms cancellation
   ↓
6. UI calls POST /api/internal/bookings/[bookingId]/cancel
   ↓
7. CancellationService.cancelBooking()
   - Updates booking status → cancelled
   - Creates cancellation record
   - Logs audit entry
   - Sends WhatsApp notification
   ↓
8. UI refreshes booking list
```

### Refund Flow

```
1. User clicks "Process Refund" on cancellation
   ↓
2. UI calls GET /api/internal/cancellations/[cancellationId]/refund/quote
   ↓
3. RefundService.getRefundQuote()
   - Fetches cancellation and payments
   - Evaluates policy via PolicyEngine
   - Returns refundable amount
   ↓
4. UI displays refund modal with policy info
   ↓
5. User selects refund amount and method
   ↓
6. UI calls POST /api/internal/cancellations/[cancellationId]/refund
   ↓
7. RefundService.processRefund()
   - Validates refund amount
   - Processes Stripe refund (if applicable)
   - Updates cancellation record
   - Logs audit entry
   - Sends WhatsApp notification
   ↓
8. UI refreshes refund queue
```

## Testing

### Unit Tests

Test policy plugins independently:
```typescript
import { hotelPolicyPlugin } from '@/services/policy/plugins/HotelPolicyPlugin';

const result = hotelPolicyPlugin.evaluateCancellationPolicy({
  organizationId: 1,
  businessCategory: 'hotel',
  bookingType: 'room',
  scheduledStart: new Date('2024-12-25'),
  cancelledAt: new Date('2024-12-23'),
  totalAmount: 200,
  paidAmount: 200,
  currency: 'USD',
  cancellationType: 'cancelled',
});
```

### Integration Tests

Test cancellation and refund workflows:
```text
import { cancelBooking } from '@/services/cancellation/CancellationService';
import { processRefund } from '@/services/refund/RefundService';

// Test cancellation
const cancellation = await cancelBooking({...});

// Test refund
const refund = await processRefund({
  cancellationId: cancellation.cancellationId,
  ...
});
```

## Future Enhancements

1. **Additional Policy Plugins**: Add plugins for spa, clinic, barbershop, etc.
2. **Refund Scheduling**: Schedule refunds for future dates
3. **Partial Refund Allocation**: Allocate refunds across multiple payments
4. **Refund History**: View complete refund history for a booking
5. **Policy Customization**: Allow businesses to customize policies via UI

## Migration Guide

### For Existing Code

If you have existing cancellation/refund code:

1. **Replace direct cancellation logic** with `CancellationService.cancelBooking()`
2. **Replace direct refund logic** with `RefundService.processRefund()`
3. **Remove hotel-specific branching** - policies handle this automatically
4. **Update UI** to use `CancellationModal` and `RefundModal`

### Example Migration

**Before:**
```typescript
if (booking.bookingType === 'room') {
  // Hotel-specific cancellation logic
} else {
  // Service-specific cancellation logic
}
```

**After:**
```text
import { cancelBooking } from '@/services/cancellation/CancellationService';

// Works for all booking types
await cancelBooking({
  organizationId,
  bookingId,
  cancellationType: 'cancelled',
  ...
});
```

## Support

For questions or issues, please refer to:
- Policy Engine: `src/services/policy/PolicyEngine.ts`
- Cancellation Service: `src/services/cancellation/CancellationService.ts`
- Refund Service: `src/services/refund/RefundService.ts`
