'use client';

import React from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';

type EarlyCheckInModalProps = {
  isOpen: boolean;
  checkInDate: Date;
  timezone?: string;
  checkInTime: string; // HH:MM format
  onConfirm: () => void;
  onCancel: () => void;
};

export function getEarlyCheckIn(scheduled: Date, now: number, timezone: string) {
  const instant = scheduled.getTime();
  if (!Number.isFinite(instant) || now >= instant) return null;
  return {
    scheduledCheckInDate: scheduled,
    checkInTime: new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(scheduled),
  };
}

export function EarlyCheckInModal({
  isOpen,
  checkInDate,
  checkInTime,
  timezone = 'UTC',
  onConfirm,
  onCancel,
}: EarlyCheckInModalProps) {
  // Format date and time for display
  const formattedDate = checkInDate.toLocaleDateString('en-US', {
    timeZone: timezone,
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

  // Format time (HH:MM to 12-hour format)
  const formatTime = (time: string) => {
    const [hours, minutes] = time.split(':');
    const hour = Number.parseInt(hours || '0', 10);
    const ampm = hour >= 12 ? 'PM' : 'AM';
    const displayHour = hour % 12 || 12;
    return `${displayHour}:${minutes || '00'} ${ampm}`;
  };

  const formattedTime = formatTime(checkInTime);

  return (
    <Dialog open={isOpen} onOpenChange={(open) => {
      if (!open) {
        onCancel();
      }
    }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-amber-100 text-amber-600 dark:bg-amber-900/30 dark:text-amber-400">
              <span className="text-lg">⚠️</span>
            </div>
            <div className="flex-1">
              <DialogTitle>Early Check-In</DialogTitle>
            </div>
          </div>
        </DialogHeader>

        <DialogDescription className="space-y-2">
          <p className="text-sm text-muted-foreground">
            This reservation is scheduled for{' '}
            <span className="font-medium text-foreground">{formattedDate}</span> at{' '}
            <span className="font-medium text-foreground">{formattedTime}</span>.
          </p>
          <p className="text-sm text-muted-foreground">
            Do you want to check the guest in early?
          </p>
        </DialogDescription>

        <DialogFooter className="flex gap-3 sm:flex-row">
          <Button
            type="button"
            variant="outline"
            onClick={onCancel}
            className="flex-1 sm:flex-initial"
          >
            Cancel
          </Button>
          <Button
            type="button"
            onClick={onConfirm}
            className="flex-1 sm:flex-initial"
          >
            Proceed with Early Check-In
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

