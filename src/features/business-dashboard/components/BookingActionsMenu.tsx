/**
 * Booking Actions Menu
 *
 * Three-dot menu component for booking cards in reservation lists.
 * Provides consistent entry points for cancellation and refund actions.
 */

'use client';

import { MoreVertical } from 'lucide-react';
import React from 'react';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

import type { SchedulerBooking } from './EditBookingDrawer';

export type BookingActionsMenuProps = {
  booking: SchedulerBooking;
  onCancelBooking: (booking: SchedulerBooking) => void;
  onIssueRefund: (booking: SchedulerBooking) => void;
  canCancel?: boolean;
  canRefund?: boolean;
};

export function BookingActionsMenu({
  booking,
  onCancelBooking,
  onIssueRefund,
  canCancel = true,
  canRefund = true,
}: BookingActionsMenuProps) {
  // Show refund button when there's a paid amount > 0
  // The RefundModal will calculate actual refundable balance based on payments
  const showRefund = canRefund && booking.paidAmount > 0;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="inline-flex items-center justify-center rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2"
          onClick={(e) => {
            e.stopPropagation();
          }}
        >
          <MoreVertical className="size-4" />
          <span className="sr-only">More actions</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        {canCancel && booking.status !== 'cancelled' && booking.status !== 'no-show' && (
          <DropdownMenuItem
            onClick={(e) => {
              e.stopPropagation();
              onCancelBooking(booking);
            }}
            className="cursor-pointer"
          >
            Cancel Booking
          </DropdownMenuItem>
        )}
        {showRefund && (
          <DropdownMenuItem
            onClick={(e) => {
              e.stopPropagation();
              onIssueRefund(booking);
            }}
            className="cursor-pointer"
          >
            Issue Refund
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
