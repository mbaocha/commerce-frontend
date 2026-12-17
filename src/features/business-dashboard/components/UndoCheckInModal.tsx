'use client';

import React from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

type UndoCheckInModalProps = {
  isOpen: boolean;
  onConfirm: () => void;
  onCancel: () => void;
};

export function UndoCheckInModal({
  isOpen,
  onConfirm,
  onCancel,
}: UndoCheckInModalProps) {
  return (
    <Dialog
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) {
          onCancel();
        }
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <div className="flex items-start gap-3">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-full bg-red-100 text-red-600 dark:bg-red-900/30 dark:text-red-400">
              <span className="text-lg">↩️</span>
            </div>
            <div className="flex-1">
              <DialogTitle>Undo Check-In</DialogTitle>
            </div>
          </div>
        </DialogHeader>

        <DialogDescription className="space-y-2">
          <p className="text-sm text-muted-foreground">
            This will revert this reservation back to
            {' '}
            <span className="font-medium text-foreground">Upcoming</span>
            .
          </p>
          <p className="text-sm text-muted-foreground">
            The guest will no longer be marked as checked in.
          </p>
          <p className="text-sm font-medium text-foreground">
            Are you sure you want to undo this action?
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
            className="flex-1 bg-red-600 text-white hover:bg-red-700 focus-visible:ring-red-500 sm:flex-initial"
          >
            Undo Check-In
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
