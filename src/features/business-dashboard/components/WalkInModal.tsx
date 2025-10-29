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
  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
      <div className="bg-background rounded-lg border border-border p-6 w-full max-w-lg mx-4 max-h-[90vh] overflow-y-auto">
        <h3 className="text-lg font-semibold mb-4">Add Walk‑in Booking/Payment</h3>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block text-sm font-medium mb-1">Customer</label>
            <input type="text" value={form.customer} onChange={(e) => onChange('customer', e.target.value)} placeholder="Customer name" className="w-full px-3 py-2 border border-input rounded-md bg-background" />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">Service</label>
            <input type="text" value={form.service} onChange={(e) => onChange('service', e.target.value)} placeholder="Service name" className="w-full px-3 py-2 border border-input rounded-md bg-background" />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">Staff</label>
            <input type="text" value={form.staff} onChange={(e) => onChange('staff', e.target.value)} placeholder="Staff member" className="w-full px-3 py-2 border border-input rounded-md bg-background" />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">Time</label>
            <input type="time" value={form.time} onChange={(e) => onChange('time', e.target.value)} className="w-full px-3 py-2 border border-input rounded-md bg-background" />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">Total Price</label>
            <input type="number" min="0" value={form.totalPrice} onChange={(e) => onChange('totalPrice', e.target.value)} placeholder="0.00" className="w-full px-3 py-2 border border-input rounded-md bg-background" />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">Reservation Fee</label>
            <input type="number" min="0" value={form.reservationFee} onChange={(e) => onChange('reservationFee', e.target.value)} placeholder="0.00" className="w-full px-3 py-2 border border-input rounded-md bg-background" />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">Payment Method</label>
            <select value={form.method} onChange={(e) => onChange('method', e.target.value)} className="w-full px-3 py-2 border border-input rounded-md bg-background">
              <option value="dialogcart">DialogCart</option>
              <option value="cash">Cash</option>
              <option value="transfer/pos">Transfer/POS</option>
            </select>
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">Status</label>
            <select value={form.status} onChange={(e) => onChange('status', e.target.value)} className="w-full px-3 py-2 border border-input rounded-md bg-background">
              <option value="completed">Completed (walk‑out)</option>
              <option value="upcoming">Upcoming (scheduled)</option>
            </select>
          </div>
        </div>

        <div className="flex gap-3 mt-6">
          <button onClick={onSave} className="flex-1 bg-primary text-primary-foreground hover:bg-primary/90 px-4 py-2 rounded-md text-sm font-medium">Save</button>
          <button onClick={onClose} className="flex-1 bg-secondary text-secondary-foreground hover:bg-secondary/80 px-4 py-2 rounded-md text-sm font-medium">Cancel</button>
        </div>
      </div>
    </div>
  );
}


