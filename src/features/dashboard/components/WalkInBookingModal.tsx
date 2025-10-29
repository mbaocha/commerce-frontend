'use client';

import React from 'react';
import type { WalkInForm } from '../dashboard.types';

interface WalkInModalProps {
  isOpen: boolean;
  form: WalkInForm;
  onClose: () => void;
  onSave: () => void;
  onChange: (field: keyof WalkInForm, value: string) => void;
}

export function WalkInBookingModal({ isOpen, form, onClose, onSave, onChange }: WalkInModalProps) {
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
            <label className="block text_sm font-medium mb-1">Time</label>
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

export function LineChart({ data, height = 240 }: { data: number[]; height?: number }) {
  const width = 800;
  const paddingX = 24;
  const paddingY = 24;
  const minVal = Math.min(...data);
  const maxVal = Math.max(...data);
  const range = Math.max(1, maxVal - minVal);
  const stepX = (width - paddingX * 2) / (data.length - 1);
  const points = data.map((v, i) => {
    const x = paddingX + i * stepX;
    const y = paddingY + (1 - (v - minVal) / range) * (height - paddingY * 2);
    return `${x},${y}`;
  });
  const path = `M ${points.join(' L ')}`;
  const area = `${path} L ${width - paddingX},${height - paddingY} L ${paddingX},${height - paddingY} Z`;

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="w-full h-60">
      <defs>
        <linearGradient id="revGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="hsl(var(--primary))" stopOpacity="0.25" />
          <stop offset="100%" stopColor="hsl(var(--primary))" stopOpacity="0.05" />
        </linearGradient>
      </defs>
      <line x1={paddingX} y1={height - paddingY} x2={width - paddingX} y2={height - paddingY} stroke="hsl(var(--muted-foreground))" strokeOpacity="0.25" />
      <line x1={paddingX} y1={paddingY} x2={paddingX} y2={height - paddingY} stroke="hsl(var(--muted-foreground))" strokeOpacity="0.25" />
      <path d={area} fill="url(#revGrad)" />
      <path d={path} fill="none" stroke="hsl(var(--primary))" strokeWidth={2} />
    </svg>
  );
}


