# Cancellation & Refund UI/UX Integration Guide

## Overview

This guide explains how to integrate the universal cancellation and refund workflow UI components into the DialogCart business dashboard.

## Components

### 1. CancellationModal
**Location**: `src/features/business-dashboard/components/CancellationModal.tsx`

**Features**:
- Booking summary display
- Required dropdown for cancellation reason
- Optional internal notes field
- Policy hint text (from PolicyEngine)
- Industry-agnostic design

**Props**:
```typescript
interface CancellationModalProps {
  isOpen: boolean;
  booking: UniversalBooking | null;
  onClose: () => void;
  onSuccess: () => void;
}
```

### 2. RefundModal
**Location**: `src/features/business-dashboard/components/RefundModal.tsx`

**Features**:
- Payment list display
- Refundable balance calculation
- Refund amount input (full/partial/custom)
- Refund method selection (Stripe, Cash, POS, Transfer, etc.)
- Optional notes field
- Industry-agnostic design

**Props**:
```typescript
interface RefundModalProps {
  isOpen: boolean;
  cancellationId: number | null;
  bookingCode?: string;
  payments: Array<{
    id: number;
    amount: number;
    currency: string;
    paymentMethod: string;
    stripePaymentIntentId?: string | null;
  }>;
  onClose: () => void;
  onSuccess: () => void;
}
```

### 3. BookingActionsMenu
**Location**: `src/features/business-dashboard/components/BookingActionsMenu.tsx`

**Features**:
- Three-dot menu (⋯) for booking cards
- Cancel Booking option
- Issue Refund option (visible only when refundable balance > 0)

**Props**:
```typescript
interface BookingActionsMenuProps {
  booking: SchedulerBooking;
  onCancelBooking: (booking: SchedulerBooking) => void;
  onIssueRefund: (booking: SchedulerBooking) => void;
  canCancel?: boolean;
  canRefund?: boolean;
}
```

## Integration Steps

### Step 1: Add Entry Points to EditBookingDrawer

The `EditBookingDrawer` component already has a "More Actions" section added. You need to pass the callback props:

```typescript
<EditBookingDrawer
  // ... existing props
  onCancelBooking={(booking) => {
    handleCancelBooking(booking);
  }}
  onIssueRefund={(booking) => {
    handleIssueRefund(booking);
  }}
/>
```

### Step 2: Add Three-Dot Menu to Booking Cards

In `DashboardRightPanel` (or wherever booking cards are rendered), add the `BookingActionsMenu`:

```typescript
import { BookingActionsMenu } from '@/features/business-dashboard/components/BookingActionsMenu';

// In your booking card rendering:
<div className="flex items-center justify-between">
  {/* Booking details */}
  <div>{/* booking info */}</div>
  
  {/* Three-dot menu */}
  <BookingActionsMenu
    booking={booking}
    onCancelBooking={handleCancelBooking}
    onIssueRefund={handleIssueRefund}
  />
</div>
```

### Step 3: Set Up State Management

Use the `useBookingActions` hook from `BookingActionsIntegration.tsx` or implement your own:

```typescript
import { useBookingActions } from '@/features/business-dashboard/components/BookingActionsIntegration';

function BusinessDashboard() {
  const [dashboardData, setDashboardData] = useState(null);
  
  const refreshDashboard = useCallback(async () => {
    const result = await getDashboardData();
    if (result.success) {
      setDashboardData(result.data);
    }
  }, []);

  const {
    handleCancelBooking,
    handleIssueRefund,
    CancellationModalComponent,
    RefundModalComponent,
  } = useBookingActions(refreshDashboard);

  return (
    <>
      {/* Your dashboard UI */}
      
      {/* Modals */}
      {CancellationModalComponent}
      {RefundModalComponent}
    </>
  );
}
```

### Step 4: Add Toast Notifications

The modals handle success internally, but you should add toast notifications in your success handlers:

```typescript
import { toast } from 'sonner'; // or your toast library

const handleCancellationSuccess = async () => {
  toast.success('Booking cancelled successfully');
  // Refresh data
  await refreshDashboard();
};

const handleRefundSuccess = async () => {
  toast.success('Refund processed successfully');
  // Refresh data
  await refreshDashboard();
};
```

## UI Behavior Rules

### Cancellation Modal

1. **Required Fields**: Reason dropdown is required (marked with *)
2. **Policy Display**: Policy hint text appears automatically from PolicyEngine
3. **Button States**: 
   - "Cancel Booking" button is disabled if:
     - Loading
     - Policy doesn't allow cancellation
     - Reason not selected
4. **Success Flow**:
   - Show success toast
   - Close modal
   - Refresh booking list
   - Update booking status badge to "Cancelled"

### Refund Modal

1. **Payment Display**: Shows all payments for the booking
2. **Refundable Balance**: Calculated automatically (paid amount - refunds)
3. **Refund Amount**: 
   - Can select full refund (button)
   - Can select 50% (button)
   - Can enter custom amount
4. **Refund Method**: 
   - Stripe options only shown if Stripe payments exist
   - Manual methods always available
5. **Button States**:
   - "Issue Refund" disabled if:
     - Loading
     - Policy doesn't allow refund
     - Amount <= 0 or > refundable balance
6. **Success Flow**:
   - Show success toast
   - Close modal
   - Refresh payment history
   - Update refund queue

## Status Badge Updates

After cancellation, update the booking status badge:

```typescript
// In your booking card component
const getStatusBadge = (status: string) => {
  if (status === 'cancelled' || status === 'no-show') {
    return {
      label: status === 'no-show' ? 'No Show' : 'Cancelled',
      className: 'bg-gray-100 text-gray-800 dark:bg-gray-800 dark:text-gray-200',
    };
  }
  // ... other statuses
};
```

## Preventing Over-Refunding

The RefundModal automatically prevents over-refunding by:
1. Validating refund amount against refundable balance
2. Showing max refundable amount from policy
3. Disabling submit if amount exceeds limit

## Industry-Agnostic Design

Both modals work identically for all business types:
- **Salons**: Same UI, policy determines refund rules
- **Hotels**: Same UI, policy determines refund rules
- **Clinics**: Same UI, policy determines refund rules
- **Spas**: Same UI, policy determines refund rules

No special-case UI branching is needed.

## Example: Complete Integration

```typescript
'use client';

import { useState, useCallback } from 'react';
import { CancellationModal } from '@/features/business-dashboard/components/CancellationModal';
import { RefundModal } from '@/features/business-dashboard/components/RefundModal';
import { BookingActionsMenu } from '@/features/business-dashboard/components/BookingActionsMenu';
import { toast } from 'sonner';
import { getBookingPayments } from '@/app/actions/dashboard';
import { getDashboardData } from '@/app/actions/dashboard';

export function BookingCard({ booking }: { booking: SchedulerBooking }) {
  const [cancellationModalOpen, setCancellationModalOpen] = useState(false);
  const [refundModalOpen, setRefundModalOpen] = useState(false);
  const [payments, setPayments] = useState([]);

  const refreshData = useCallback(async () => {
    await getDashboardData();
  }, []);

  const handleCancelBooking = useCallback((booking: SchedulerBooking) => {
    setCancellationModalOpen(true);
  }, []);

  const handleIssueRefund = useCallback(async (booking: SchedulerBooking) => {
    const paymentsResult = await getBookingPayments(booking.bookingId);
    if (paymentsResult.success) {
      setPayments(paymentsResult.data);
      setRefundModalOpen(true);
    }
  }, []);

  const handleCancellationSuccess = useCallback(async () => {
    toast.success('Booking cancelled successfully');
    setCancellationModalOpen(false);
    await refreshData();
  }, [refreshData]);

  const handleRefundSuccess = useCallback(async () => {
    toast.success('Refund processed successfully');
    setRefundModalOpen(false);
    await refreshData();
  }, [refreshData]);

  return (
    <>
      <div className="booking-card">
        {/* Booking details */}
        <BookingActionsMenu
          booking={booking}
          onCancelBooking={handleCancelBooking}
          onIssueRefund={handleIssueRefund}
        />
      </div>

      <CancellationModal
        isOpen={cancellationModalOpen}
        booking={convertToUniversalBooking(booking)}
        onClose={() => setCancellationModalOpen(false)}
        onSuccess={handleCancellationSuccess}
      />

      <RefundModal
        isOpen={refundModalOpen}
        cancellationId={null} // TODO: Get from cancellation record
        bookingCode={booking.bookingCode}
        payments={payments}
        onClose={() => setRefundModalOpen(false)}
        onSuccess={handleRefundSuccess}
      />
    </>
  );
}
```

## Testing Checklist

- [ ] Cancel booking from EditBookingDrawer "More Actions"
- [ ] Cancel booking from booking card three-dot menu
- [ ] Issue refund from EditBookingDrawer "More Actions"
- [ ] Issue refund from booking card three-dot menu
- [ ] Verify toast notifications appear
- [ ] Verify booking status updates to "Cancelled"
- [ ] Verify refund appears in payment history
- [ ] Verify modals work for salon bookings
- [ ] Verify modals work for hotel bookings
- [ ] Verify policy hints display correctly
- [ ] Verify refundable balance calculation
- [ ] Verify over-refund prevention

## Troubleshooting

### Modal doesn't open
- Check that `isOpen` prop is set correctly
- Verify callback functions are passed correctly

### Refund modal shows no payments
- Ensure `getBookingPayments` is called before opening modal
- Check that payments array is passed correctly

### Policy hint doesn't show
- Verify cancellation quote API is called
- Check that PolicyEngine plugins are registered

### Toast notifications don't appear
- Ensure toast library is imported correctly
- Check toast provider is set up in app layout

