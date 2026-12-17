'use client';

import React, { useCallback, useEffect, useState } from 'react';

import type { GuestRequirements } from '@/types/AvailabilitySettings';

type Mode = 'settings';

type GuestRequirementsFormProps = {
  initial?: Partial<GuestRequirements>;
  mode?: Mode;
  onSubmit?: (data: GuestRequirements) => Promise<void> | void;
  onRegisterSubmit?: (submit: () => void) => void;
};

const ID_TYPE_OPTIONS: Array<{ value: GuestRequirements['allowedTypes'][number]; label: string }> = [
  { value: 'passport', label: 'Passport' },
  { value: 'national_id', label: 'National ID' },
  { value: 'driver_license', label: 'Driver License' },
  { value: 'voter_id', label: 'Voter ID' },
  { value: 'other', label: 'Other' },
];

const defaultData: GuestRequirements = {
  requirementLevel: 'primary_on_checkin',
  allowedTypes: ['passport', 'national_id', 'driver_license'],
  captureMode: 'number_only',
  requireVerificationCheckbox: true,
  allowIdNotes: true,
  collectDobForPrimary: false,
  collectDobForOtherAdults: false,
  collectDobForMinors: false,
  collectAddressForPrimary: false,
};

export default function GuestRequirementsForm(props: GuestRequirementsFormProps) {
  const { initial, mode = 'settings', onSubmit, onRegisterSubmit } = props;
  const [data, setData] = useState<GuestRequirements>(() => ({
    ...defaultData,
    ...initial,
    allowedTypes: initial?.allowedTypes || defaultData.allowedTypes,
  }));
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  // Use ref to store latest data to prevent infinite loops
  const dataRef = React.useRef(data);
  useEffect(() => {
    dataRef.current = data;
  }, [data]);

  const save = useCallback(async () => {
    const validate = (currentData: typeof data): string | null => {
      if (currentData.requirementLevel !== 'none' && currentData.allowedTypes.length === 0) {
        return 'At least one ID type must be selected when requirements are enabled';
      }
      return null;
    };

    const currentData = dataRef.current;
    setError(null);
    setSuccess(null);
    const err = validate(currentData);
    if (err) {
      setError(err);
      return;
    }
    setIsSaving(true);
    try {
      if (onSubmit) {
        await onSubmit(currentData);
        setSuccess('Saved successfully');
        return;
      }

      // Save directly (settings mode)
      const { saveGuestRequirements } = await import('@/app/actions/guest-requirements');
      const result = await saveGuestRequirements(currentData);

      if (!result.success) {
        throw new Error(result.error || 'Failed to save guest requirements');
      }

      setSuccess('Guest requirements saved successfully');
      setTimeout(() => {
        setSuccess(null);
      }, 3000);
    } catch (e) {
      console.error('[GuestRequirementsForm] Save error:', e);
      setError(e instanceof Error ? e.message : 'Failed to save guest requirements');
    } finally {
      setIsSaving(false);
    }
  }, [onSubmit]); // Only depend on onSubmit, not data

  // Register submit handler if provided
  useEffect(() => {
    if (onRegisterSubmit) {
      onRegisterSubmit(save);
    }
  }, [onRegisterSubmit, save]);

  // Load initial data
  useEffect(() => {
    let isMounted = true;

    const loadData = async () => {
      if (mode === 'settings' && !initial) {
        try {
          setIsLoading(true);
          const { loadGuestRequirements } = await import('@/app/actions/guest-requirements');
          const result = await loadGuestRequirements();
          if (isMounted && result.success && result.data) {
            setData({
              ...defaultData,
              ...result.data,
              allowedTypes: result.data.allowedTypes || defaultData.allowedTypes,
              // Ensure new fields are included with defaults if missing
              collectDobForPrimary: result.data.collectDobForPrimary ?? defaultData.collectDobForPrimary,
              collectDobForOtherAdults: result.data.collectDobForOtherAdults ?? defaultData.collectDobForOtherAdults,
              collectDobForMinors: result.data.collectDobForMinors ?? defaultData.collectDobForMinors,
              collectAddressForPrimary: result.data.collectAddressForPrimary ?? defaultData.collectAddressForPrimary,
            });
          }
        } catch (error) {
          console.error('[GuestRequirementsForm] Error loading data:', error);
        } finally {
          if (isMounted) {
            setIsLoading(false);
          }
        }
      }
    };

    void loadData();

    return () => {
      isMounted = false;
    };
  }, [mode, initial]);

  const toggleIdType = (type: GuestRequirements['allowedTypes'][number]) => {
    setData((prev) => {
      const newTypes = prev.allowedTypes.includes(type)
        ? prev.allowedTypes.filter(t => t !== type)
        : [...prev.allowedTypes, type];
      return { ...prev, allowedTypes: newTypes };
    });
  };

  if (isLoading) {
    return (
      <div className="py-8 text-center">
        <p className="text-muted-foreground">Loading guest requirements...</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold text-foreground">Guest Requirements</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Configure what identification information is required from guests during check-in.
        </p>
      </div>

      {error && (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">
          {error}
        </div>
      )}

      {success && (
        <div className="rounded-md border border-green-200 bg-green-50 p-3 text-sm text-green-800">
          {success}
        </div>
      )}

      {/* Requirement Level */}
      <div className="space-y-2">
        <label className="block text-sm font-medium text-foreground">
          When to Require Guest ID

          <select
            value={data.requirementLevel}
            onChange={e => setData(prev => ({ ...prev, requirementLevel: e.target.value as GuestRequirements['requirementLevel'] }))}
            className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
          >
            <option value="none">No requirement</option>
            <option value="primary_on_checkin">Primary guest ID at check-in</option>
            <option value="all_on_checkin">All occupants ID at check-in</option>
          </select>
        </label>
        <p className="text-xs text-muted-foreground">
          {data.requirementLevel === 'none' && 'No ID information will be collected.'}
          {data.requirementLevel === 'primary_on_checkin' && 'The check-in process will ask for the primary guest\'s ID information.'}
          {data.requirementLevel === 'all_on_checkin' && 'The check-in process will ask for ID information for each occupant.'}
        </p>
      </div>

      {/* Allowed ID Types - only show if requirement level is not 'none' */}
      {data.requirementLevel !== 'none' && (
        <div className="space-y-2">
          <span className="block text-sm font-medium text-foreground">
            Allowed ID Types
          </span>
          <div className="space-y-2">
            {ID_TYPE_OPTIONS.map(option => (
              <label key={option.value} className="flex items-center space-x-2">
                <input
                  type="checkbox"
                  checked={data.allowedTypes.includes(option.value)}
                  onChange={() => toggleIdType(option.value)}
                  className="size-4 rounded border-gray-300 text-primary focus:ring-primary"
                />
                <span className="text-sm text-foreground">{option.label}</span>
              </label>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            Select which types of identification documents are accepted from guests.
          </p>
        </div>
      )}

      {/* Capture Mode - only show if requirement level is not 'none' */}
      {data.requirementLevel !== 'none' && (
        <div className="space-y-2">
          <label className="block text-sm font-medium text-foreground">
            Capture Mode

            <select
              value={data.captureMode}
              onChange={e => setData(prev => ({ ...prev, captureMode: e.target.value as GuestRequirements['captureMode'] }))}
              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
            >
              <option value="number_only">ID Number Only</option>
              <option value="number_and_type">ID Number + Type</option>
            </select>
          </label>
          <p className="text-xs text-muted-foreground">
            {data.captureMode === 'number_only' && 'Only the ID number will be collected. ID type selection will be hidden.'}
            {data.captureMode === 'number_and_type' && 'Both the ID number and type will be collected.'}
          </p>
        </div>
      )}

      {/* Additional Options */}
      {data.requirementLevel !== 'none' && (
        <div className="space-y-4">
          <div className="flex items-center space-x-2">
            <input
              type="checkbox"
              id="requireVerificationCheckbox"
              checked={data.requireVerificationCheckbox}
              onChange={e => setData(prev => ({ ...prev, requireVerificationCheckbox: e.target.checked }))}
              className="size-4 rounded border-gray-300 text-primary focus:ring-primary"
            />
            <label htmlFor="requireVerificationCheckbox" className="text-sm font-medium text-foreground">
              Show "ID Verified" checkbox
            </label>
          </div>
          <p className="ml-6 text-xs text-muted-foreground">
            When enabled, staff can mark IDs as verified during check-in.
          </p>

          <div className="flex items-center space-x-2">
            <input
              type="checkbox"
              id="allowIdNotes"
              checked={data.allowIdNotes}
              onChange={e => setData(prev => ({ ...prev, allowIdNotes: e.target.checked }))}
              className="size-4 rounded border-gray-300 text-primary focus:ring-primary"
            />
            <label htmlFor="allowIdNotes" className="text-sm font-medium text-foreground">
              Allow ID notes
            </label>
          </div>
          <p className="ml-6 text-xs text-muted-foreground">
            When enabled, staff can add notes about the ID document.
          </p>
        </div>
      )}

      {/* Date of Birth Collection */}
      <div className="space-y-2">
        <span className="block text-sm font-medium text-foreground">
          Date of Birth Collection
        </span>
        <div className="space-y-2 rounded-md border border-border bg-muted/20 p-4">
          <div className="flex items-center space-x-2">
            <input
              type="checkbox"
              id="collectDobForPrimary"
              checked={data.collectDobForPrimary}
              onChange={e => setData(prev => ({ ...prev, collectDobForPrimary: e.target.checked }))}
              className="size-4 rounded border-gray-300 text-primary focus:ring-primary"
            />
            <label htmlFor="collectDobForPrimary" className="text-sm font-medium text-foreground">
              Primary guest
            </label>
          </div>
          <div className="flex items-center space-x-2">
            <input
              type="checkbox"
              id="collectDobForOtherAdults"
              checked={data.collectDobForOtherAdults}
              onChange={e => setData(prev => ({ ...prev, collectDobForOtherAdults: e.target.checked }))}
              className="size-4 rounded border-gray-300 text-primary focus:ring-primary"
            />
            <label htmlFor="collectDobForOtherAdults" className="text-sm font-medium text-foreground">
              Other adults
            </label>
          </div>
          <div className="flex items-center space-x-2">
            <input
              type="checkbox"
              id="collectDobForMinors"
              checked={data.collectDobForMinors}
              onChange={e => setData(prev => ({ ...prev, collectDobForMinors: e.target.checked }))}
              className="size-4 rounded border-gray-300 text-primary focus:ring-primary"
            />
            <label htmlFor="collectDobForMinors" className="text-sm font-medium text-foreground">
              Minors (children)
            </label>
          </div>
        </div>
        <p className="text-xs text-muted-foreground">
          Select which guest groups should provide their date of birth during check-in.
        </p>
      </div>

      {/* Address Collection */}
      <div className="space-y-2">
        <span className="block text-sm font-medium text-foreground">
          Address Collection
        </span>
        <div className="space-y-2 rounded-md border border-border bg-muted/20 p-4">
          <div className="flex items-center space-x-2">
            <input
              type="checkbox"
              id="collectAddressForPrimary"
              checked={data.collectAddressForPrimary}
              onChange={e => setData(prev => ({ ...prev, collectAddressForPrimary: e.target.checked }))}
              className="size-4 rounded border-gray-300 text-primary focus:ring-primary"
            />
            <label htmlFor="collectAddressForPrimary" className="text-sm font-medium text-foreground">
              Collect address for primary guest
            </label>
          </div>
        </div>
        <p className="text-xs text-muted-foreground">
          When enabled, the primary guest's address will be collected during check-in.
        </p>
      </div>

      {/* Save Button - only in settings mode without external submit handler */}
      {mode === 'settings' && !onRegisterSubmit && (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => void save()}
            disabled={isSaving}
            className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground ring-offset-background transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50"
          >
            {isSaving ? 'Saving...' : 'Save Changes'}
          </button>
        </div>
      )}
    </div>
  );
}
