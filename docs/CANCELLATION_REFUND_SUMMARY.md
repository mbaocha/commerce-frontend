# Cancellation & Refund Workflow - Implementation Summary

> Historical dashboard implementation reference. The approved canonical service workflow now requires Commerce to initiate policy-eligible refunds after explicitly authorized cancellation. The policy supplies advance authorization. Operator selection is for discretionary refunds and overrides. The examples below describe the earlier implementation and do not specify future acceptance. [Current proposal and acceptance](../../dialogcart/.agents/skills/refund-stabilization/journeys.md#implementation-proposal)

## ✅ Completed Deliverables

### 1. Universal Booking Model ✅
- **File**: `src/types/booking.ts`
- Defines shared booking schema usable by all businesses
- Hotel-specific fields stored in metadata, not as required fields
- Includes `UniversalBooking`, `BookingMetadata`, `BookingCustomer`, `BookingService`, `BookingPayment` interfaces

### 2. Policy Engine ✅
- **Files**:
  - `src/services/policy/PolicyEngine.ts` - Core engine
  - `src/services/policy/plugins/DefaultPolicyPlugin.ts` - Default fallback
  - `src/services/policy/plugins/HotelPolicyPlugin.ts` - Hotel policies
  - `src/services/policy/plugins/SalonPolicyPlugin.ts` - Salon policies
  - `src/services/policy/plugins/index.ts` - Plugin registration
- Modular plugin architecture
- Business-specific policies plug in cleanly
- No changes needed to core cancellation/refund logic when adding new business types

### 3. Cancellation Service ✅
- **File**: `src/services/cancellation/CancellationService.ts`
- Standalone cancellation engine
- Works for any booking type without special-case branching
- Updates booking status → cancelled
- Logs audit trail entry
- Sends WhatsApp notifications
- Applies business-specific policies via PolicyEngine
- **Legacy behavior.** This dashboard service did not initiate refunds. The approved target requires Commerce to commit the obligation with cancellation and execute the refund after commit. Implementation and verification are pending.

### 4. Refund Service ✅
- **File**: `src/services/refund/RefundService.ts`
- Standalone refund engine
- Refunds based on payments, not booking type
- Supports full and partial refunds
- Handles multi-payment scenarios
- Supports Stripe automatic refunds and manual refunds (cash, POS, transfer, mobile_money)
- Logs audit entries
- Sends WhatsApp confirmations
- Does not rely on hotel concepts

### 5. Audit Service ✅
- **File**: `src/services/audit/AuditService.ts`
- **Schema**: Added to `src/models/Schema.ts` as `auditLogsSchema`
- **Migration**: `migrations/legacy/0022_create_audit_logs_table.sql`
- Logs all cancellation and refund actions
- Tracks: `booking_cancelled`, `booking_refunded`, `refund_processed`, `refund_failed`

### 6. WhatsApp Notification Service ✅
- **File**: `src/services/notifications/WhatsAppNotificationService.ts`
- Sends cancellation confirmations (with refund policy info)
- Sends refund confirmations (with refund amount and method)
- Supports demo mode and Twilio integration
- Templates work identically for all business types

### 7. API Routes ✅
- **Cancellation**: `src/app/api/internal/bookings/[bookingId]/cancel/route.ts`
  - POST: Cancel a booking
  - GET: Get cancellation quote (preview policy)
- **Refund**: `src/app/api/internal/cancellations/[cancellationId]/refund/route.ts`
  - POST: Process a refund
  - GET: Get refund quote (preview policy)

### 8. UI Components ✅
- **CancellationModal**: `src/features/business-dashboard/components/CancellationModal.tsx`
  - Booking summary display
  - Cancellation policy preview
  - Cancellation type selection
  - Reason and notes collection
- **RefundModal**: `src/features/business-dashboard/components/RefundModal.tsx`
  - Payment summary display
  - Refund policy preview
  - Refund amount selection (full, partial, custom)
  - Refund method selection (Stripe, cash, POS, transfer, etc.)

## Architecture Highlights

### Universal Design
- ✅ No hotel-specific branching in cancellation/refund logic
- ✅ All business types use the same workflow
- ✅ Business-specific rules handled via PolicyEngine plugins

### Separation of Concerns
- ✅ Cancellation and refund are separate, independent services
- ✅ Historical dashboard cancellation left refunds for separate operator action
- ✅ Refunds are payment-based, not booking-type-based

### Extensibility
- ✅ Add new business types by creating a policy plugin
- ✅ No changes needed to core services
- ✅ UI components work identically for all business types

## File Structure

```
src/
├── types/
│   ├── booking.ts                    # Universal booking model
│   └── policy.ts                      # Policy types and interfaces
├── services/
│   ├── policy/
│   │   ├── PolicyEngine.ts            # Core policy engine
│   │   └── plugins/
│   │       ├── index.ts               # Plugin registration
│   │       ├── DefaultPolicyPlugin.ts
│   │       ├── HotelPolicyPlugin.ts
│   │       └── SalonPolicyPlugin.ts
│   ├── cancellation/
│   │   └── CancellationService.ts    # Cancellation engine
│   ├── refund/
│   │   └── RefundService.ts          # Refund engine
│   ├── audit/
│   │   └── AuditService.ts           # Audit logging
│   └── notifications/
│       └── WhatsAppNotificationService.ts
├── app/api/internal/
│   ├── bookings/[bookingId]/cancel/
│   │   └── route.ts                  # Cancellation API
│   └── cancellations/[cancellationId]/refund/
│       └── route.ts                   # Refund API
└── features/business-dashboard/components/
    ├── CancellationModal.tsx          # Cancellation UI
    └── RefundModal.tsx                # Refund UI
```

## Usage Examples

### Cancelling a Booking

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

// Result includes:
// - cancellationId
// - booking (updated)
// - policyResult (refund type, percentage, message)
```

### Processing a Refund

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

// Result includes:
// - refundId (Stripe refund ID or manual reference)
// - refundStatus ('pending' | 'processed' | 'failed')
```

### Adding a New Policy Plugin

```typescript
// src/services/policy/plugins/ClinicPolicyPlugin.ts
import type { PolicyContext, PolicyPlugin, RefundContext } from '@/types/policy';

// Register in src/services/policy/plugins/index.ts
import { clinicPolicyPlugin } from './ClinicPolicyPlugin';

export const clinicPolicyPlugin: PolicyPlugin = {
  businessCategory: 'clinic',

  evaluateCancellationPolicy(context: PolicyContext) {
    // Clinic-specific cancellation logic
    const hoursUntilStart = (context.scheduledStart.getTime() - context.cancelledAt.getTime()) / (1000 * 60 * 60);

    if (hoursUntilStart >= 48) {
      return {
        canCancel: true,
        refundType: 'free',
        refundPercentage: 100,
      };
    }

    // ... more logic
  },

  evaluateRefundPolicy(context: RefundContext) {
    // Clinic-specific refund logic
    const totalPaid = context.payments.reduce((sum, p) => sum + p.amount, 0);

    return {
      canRefund: true,
      refundableAmount: totalPaid,
      refundPercentage: 100,
    };
  },
};
policyEngine.registerPlugin(clinicPolicyPlugin);
```

## Next Steps

1. Follow the [Commerce migration runbook](COMMERCE_MIGRATIONS.md). Archived SQL is historical evidence only.
2. **Test**: Test cancellation and refund workflows for different business types
3. **Integrate UI**: Add CancellationModal and RefundModal to business dashboard
4. **Add More Plugins**: Create plugins for spa, clinic, barbershop as needed
5. **Configure WhatsApp**: Set up Twilio integration for production

## Testing Checklist

- [ ] Cancel a service booking (salon)
- [ ] Cancel a room booking (hotel)
- [ ] Verify cancellation policy differs by business type
- [ ] Process Stripe automatic refund
- [ ] Process manual refund (cash)
- [ ] Verify audit logs are created
- [ ] Verify WhatsApp notifications are sent
- [ ] Test partial refunds
- [ ] Test multi-payment refunds
- [ ] Verify UI modals work for all business types

## Support

See `docs/CANCELLATION_REFUND_WORKFLOW.md` for detailed documentation.
