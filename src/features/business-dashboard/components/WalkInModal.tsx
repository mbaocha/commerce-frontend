'use client';

import React from 'react';

import type { WalkInForm } from '../business-dashboard.types';

export function WalkInModal(props: {
  isOpen: boolean;
  form: WalkInForm;
  onClose: () => void;
  onSave: () => void;
  onChange: (field: keyof WalkInForm, value: string) => void;
}) {
  const { isOpen, form, onClose, onSave, onChange } = props;
  if (!isOpen) {
    return null;
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-50">
      <div className="mx-4 max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-lg border border-border bg-background p-6">
        <h3 className="mb-4 text-lg font-semibold">Add Walk‑in Booking/Payment</h3>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div>
            <label className="mb-1 block text-sm font-medium">Customer</label>
            <input type="text" value={form.customer} onChange={e => onChange('customer', e.target.value)} placeholder="Customer name" className="w-full rounded-md border border-input bg-background px-3 py-2" />
          </div>
          <div>
            <label className="mb-1 block text-sm font-medium">Service</label>
            <input type="text" value={form.service} onChange={e => onChange('service', e.target.value)} placeholder="Service name" className="w-full rounded-md border border-input bg-background px-3 py-2" />
          </div>
          <div>
            <label className="mb-1 block text-sm font-medium">Staff</label>
            <input type="text" value={form.staff} onChange={e => onChange('staff', e.target.value)} placeholder="Staff member" className="w-full rounded-md border border-input bg-background px-3 py-2" />
          </div>
          <div>
            <label className="mb-1 block text-sm font-medium">Time</label>
            <input type="time" value={form.time} onChange={e => onChange('time', e.target.value)} className="w-full rounded-md border border-input bg-background px-3 py-2" />
          </div>
          <div>
            <label className="mb-1 block text-sm font-medium">Total Price</label>
            <input type="number" min="0" value={form.totalPrice} onChange={e => onChange('totalPrice', e.target.value)} placeholder="0.00" className="w-full rounded-md border border-input bg-background px-3 py-2" />
          </div>
          <div>
            <label className="mb-1 block text-sm font-medium">Reservation Fee</label>
            <input type="number" min="0" value={form.reservationFee} onChange={e => onChange('reservationFee', e.target.value)} placeholder="0.00" className="w-full rounded-md border border-input bg-background px-3 py-2" />
          </div>
          <div>
            <label className="mb-1 block text-sm font-medium">Payment Method</label>
            <select value={form.method} onChange={e => onChange('method', e.target.value)} className="w-full rounded-md border border-input bg-background px-3 py-2">
              <option value="dialogcart">DialogCart</option>
              <option value="cash">Cash</option>
              <option value="transfer/pos">Transfer/POS</option>
            </select>
          </div>
          <div>
            <label className="mb-1 block text-sm font-medium">Status</label>
            <select value={form.status} onChange={e => onChange('status', e.target.value)} className="w-full rounded-md border border-input bg-background px-3 py-2">
              <option value="completed">Completed (walk‑out)</option>
              <option value="upcoming">Upcoming (scheduled)</option>
            </select>
          </div>
        </div>

        <div className="mt-6 flex gap-3">
          <button onClick={onSave} className="flex-1 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90">Save</button>
          <button onClick={onClose} className="flex-1 rounded-md bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground hover:bg-secondary/80">Cancel</button>
        </div>
      </div>
    </div>
  );
}
