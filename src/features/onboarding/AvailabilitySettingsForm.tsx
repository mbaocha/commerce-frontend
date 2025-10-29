'use client';

import React from 'react';
import BusinessHoursForm from './BusinessHoursForm';
import BookingRulesForm from './BookingRulesForm';
import HolidaysForm from './HolidaysForm';
import StaffManager from './StaffManager';
import CancellationRulesForm from './CancellationRulesForm';

type Mode = 'onboarding' | 'settings';

interface AvailabilitySettingsFormProps {
  mode?: Mode;
}

export default function AvailabilitySettingsForm(props: AvailabilitySettingsFormProps) {
  const { mode = 'settings' } = props;

  return (
    <div className="space-y-6">
      {mode === 'onboarding' && (
        <header className="mb-6">
          <h1 className="text-xl font-semibold">Step 3: Configure Availability & Booking Rules</h1>
          <p className="text-muted-foreground mt-1">Set business hours, booking limits, holidays, staff schedules, and leaves.</p>
        </header>
      )}

      {/* Business Hours */}
      <div className="bg-card rounded-lg border border-border p-6 md:p-8">
        <BusinessHoursForm mode={mode} />
      </div>

      {/* Booking Limits */}
      <div className="bg-card rounded-lg border border-border p-6 md:p-8">
        <BookingRulesForm mode={mode} />
      </div>

      {/* Special Closures & Holidays */}
      <div className="bg-card rounded-lg border border-border p-6 md:p-8">
        <HolidaysForm mode={mode} />
      </div>

      {/* Staff Availability */}
      <div className="bg-card rounded-lg border border-border p-6 md:p-8">
        <StaffManager mode={mode} />
      </div>

      {/* Cancellation Rules */}
      <div className="bg-card rounded-lg border border-border p-6 md:p-8">
        <CancellationRulesForm mode={mode} />
      </div>
    </div>
  );
}

