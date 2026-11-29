'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';

import { getBusinessTimezone, getCountryTimezones, getEnabledCountriesForSelect } from '@/config/countries';
import { listBusinessCategories } from '@/config/globalConfig';

type Mode = 'onboarding' | 'settings';

export type ProfileFormData = {
  businessType: 'individual' | 'company';
  businessName: string;
  firstName?: string;
  lastName?: string;
  businessCategory: string;
  businessPhone: string;
  businessAbout: string;
  country: string;
  timezone?: string;
};

type ProfileFormProps = {
  initialData?: ProfileFormData;
  mode?: Mode;
  onChange?: (data: ProfileFormData) => void;
  onSubmit?: (data: ProfileFormData) => Promise<void> | void;
};

export default function ProfileForm(props: ProfileFormProps) {
  const { initialData, mode = 'settings', onChange, onSubmit } = props;

  const [formData, setFormData] = useState<ProfileFormData>(initialData || {
    businessType: 'company',
    businessName: '',
    firstName: '',
    lastName: '',
    businessCategory: '',
    businessPhone: '',
    businessAbout: '',
    country: 'GB',
  });

  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);

  // Cache key for profile data
  const cacheKey = 'profile_form_data';
  const cacheTimestampKey = 'profile_form_timestamp';
  const cacheTTL = 30000; // 30 seconds
  const hasLoadedRef = useRef(false);
  const lastInitialSerializedRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      // Check if initialData has meaningful values (not just empty defaults)
      const hasMeaningfulData = initialData && (
        initialData.businessName?.trim()
        || initialData.businessCategory?.trim()
        || initialData.businessPhone?.trim()
        || initialData.businessAbout?.trim()
        || (initialData.firstName?.trim() && initialData.lastName?.trim())
      );

      if (initialData !== undefined && hasMeaningfulData) {
        // Serialize and compare to avoid infinite loops from changed object identity
        const serialized = JSON.stringify(initialData);
        if (lastInitialSerializedRef.current !== serialized) {
          lastInitialSerializedRef.current = serialized;
          // Only update if values differ
          setFormData((prev) => {
            const hasChanged
              = prev.businessType !== initialData.businessType
              || prev.businessName !== initialData.businessName
              || prev.firstName !== (initialData.firstName || '')
              || prev.lastName !== (initialData.lastName || '')
              || prev.businessCategory !== initialData.businessCategory
              || prev.businessPhone !== initialData.businessPhone
              || prev.businessAbout !== initialData.businessAbout
              || prev.country !== initialData.country
              || prev.timezone !== initialData.timezone;
            if (hasChanged) {
              console.log('[ProfileForm] Updating formData from initialData, country:', initialData.country);
              return initialData as ProfileFormData;
            }
            return prev;
          });
        }
        hasLoadedRef.current = true;
        return;
      }

      // If initialData is undefined or empty, load from database (unless already loaded)

      // Check cache first (only in settings mode to avoid remount refetch)
      if (mode === 'settings' && typeof window !== 'undefined') {
        const cachedData = sessionStorage.getItem(cacheKey);
        const cachedTimestamp = sessionStorage.getItem(cacheTimestampKey);

        if (cachedData && cachedTimestamp) {
          const age = Date.now() - Number.parseInt(cachedTimestamp, 10);
          if (age < cacheTTL && !cancelled) {
            try {
              const parsed = JSON.parse(cachedData);
              setFormData(parsed);
              setIsLoading(false);
              hasLoadedRef.current = true;
              console.log('[ProfileForm] using cached data');
              return; // Skip API call
            } catch (e) {
              console.error('Error parsing cached profile data:', e);
            }
          }
        }

        // Prevent duplicate loads if already loaded in this session
        if (hasLoadedRef.current) {
          return;
        }
      }

      setIsLoading(true);
      setError(null);
      try {
        const mod = await import('@/app/actions/organization');
        const res = await mod.loadOrganization();
        console.log('ProfileForm loadOrganization result:', res);
        if (!cancelled) {
          if (res?.success && res.data) {
            const loadedData = {
              businessType: (res.data.businessType as 'individual' | 'company') || 'company',
              businessName: res.data.businessName || '',
              firstName: res.data.firstName || '',
              lastName: res.data.lastName || '',
              businessCategory: res.data.businessCategoryId || '',
              businessPhone: res.data.businessPhone || '',
              businessAbout: res.data.businessAbout || '',
              country: res.data.country || 'GB',
              timezone: res.data.timezone || '',
            };
            setFormData(loadedData);
            hasLoadedRef.current = true;

            // Cache the data
            if (mode === 'settings' && typeof window !== 'undefined') {
              try {
                sessionStorage.setItem(cacheKey, JSON.stringify(loadedData));
                sessionStorage.setItem(cacheTimestampKey, Date.now().toString());
              } catch (e) {
                console.error('Error caching profile data:', e);
              }
            }
          } else if (res?.success && !res.data) {
            // Organization doesn't exist yet - keep default values
            console.log('ProfileForm: No organization found, keeping default values');
          }
        }
      } catch (e: any) {
        console.error('ProfileForm load error:', e);
        if (!cancelled) {
          setError(e?.message || 'Failed to load profile data');
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, [initialData, mode]);

  const title = useMemo(() => (
    mode === 'onboarding' ? 'Step 1: Tell Us About Your Business' : 'Profile'
  ), [mode]);

  const subtitle = useMemo(() => (
    mode === 'onboarding' ? 'Help us understand your business so we can set up the right features for you.' : undefined
  ), [mode]);

  const countryTimezones = getCountryTimezones(formData.country);
  const timezone = getBusinessTimezone(formData.country, formData.timezone);
  const timezoneOptions = timezone && !countryTimezones.includes(timezone)
    ? [...countryTimezones, timezone]
    : countryTimezones;

  const handleInputChange = (field: keyof ProfileFormData, value: string) => {
    const updated = { ...formData, timezone, [field]: value };
    if (field === 'country') {
      const matchingTimezone = getCountryTimezones(value).find(option => option === timezone);
      updated.timezone = getBusinessTimezone(value, matchingTimezone);
    }
    console.log(`[ProfileForm] handleInputChange: ${field} = ${value}`);
    setFormData(updated);
    if (onChange) {
      console.log('[ProfileForm] Calling onChange with updated data, country:', updated.country);
      onChange(updated);
    }
  };

  const save = async () => {
    setIsLoading(true);
    setError(null);
    setSaveStatus('saving');
    try {
      if (onSubmit) {
        await onSubmit({ ...formData, timezone });
        setSaveStatus('saved');
        setTimeout(() => setSaveStatus('idle'), 2000);
      } else {
        const formDataToSend = new FormData();
        formDataToSend.append('businessType', formData.businessType);
        formDataToSend.append('businessName', formData.businessName);
        formDataToSend.append('firstName', formData.firstName || '');
        formDataToSend.append('lastName', formData.lastName || '');
        formDataToSend.append('businessCategoryId', formData.businessCategory);
        formDataToSend.append('businessPhone', formData.businessPhone);
        formDataToSend.append('businessAbout', formData.businessAbout);
        formDataToSend.append('country', formData.country);
        formDataToSend.append('timezone', timezone);

        const mod = await import('@/app/actions/organization');
        const result = await mod.saveOrganization(formDataToSend);

        if (result.success) {
          setSaveStatus('saved');
          setTimeout(() => setSaveStatus('idle'), 2000);
        } else {
          throw new Error(result.error || 'Failed to save profile');
        }
      }
    } catch (e: any) {
      setError(e?.message || 'Failed to save profile');
      setSaveStatus('error');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="rounded-lg border border-border bg-card p-6">
      {mode === 'onboarding' && subtitle && (
        <header className="mb-6">
          <h1 className="text-xl font-semibold text-foreground">{title}</h1>
          <p className="mt-1 text-muted-foreground">{subtitle}</p>
          {saveStatus === 'saving' && (
            <div className="mt-2 text-sm text-blue-600">💾 Saving...</div>
          )}
          {saveStatus === 'saved' && (
            <div className="mt-2 text-sm text-green-600">✅ Saved successfully</div>
          )}
          {saveStatus === 'error' && (
            <div className="mt-2 text-sm text-red-600">❌ Error saving data</div>
          )}
        </header>
      )}
      {mode === 'settings' && <h3 className="mb-4 text-lg font-semibold text-foreground">{title}</h3>}

      <div className="rounded-lg border border-border bg-card p-6 md:p-8">
        <div className="grid gap-5">
          {/* Business Type Selection */}
          <div>
            <label className="mb-3 block text-sm font-medium text-card-foreground">What best describes you?</label>
            <div className="space-y-3">
              <label className={`flex items-center space-x-3 ${mode === 'settings' ? 'cursor-default' : 'cursor-pointer'}`}>
                <input
                  type="radio"
                  name="businessType"
                  value="individual"
                  checked={formData.businessType === 'individual'}
                  onChange={e => handleInputChange('businessType', e.target.value as 'individual' | 'company')}
                  disabled={mode === 'settings'}
                  className="size-4 border-gray-300 text-primary focus:ring-primary disabled:cursor-not-allowed disabled:opacity-50"
                />
                <span className="text-sm text-card-foreground">Individual/Sole Trader</span>
              </label>
              <label className={`flex items-center space-x-3 ${mode === 'settings' ? 'cursor-default' : 'cursor-pointer'}`}>
                <input
                  type="radio"
                  name="businessType"
                  value="company"
                  checked={formData.businessType === 'company'}
                  onChange={e => handleInputChange('businessType', e.target.value as 'individual' | 'company')}
                  disabled={mode === 'settings'}
                  className="size-4 border-gray-300 text-primary focus:ring-primary disabled:cursor-not-allowed disabled:opacity-50"
                />
                <span className="text-sm text-card-foreground">Company/Business</span>
              </label>
            </div>
          </div>

          {/* Business/Individual Name */}
          {formData.businessType === 'individual'
            ? (
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  <div>
                    <label htmlFor="firstName" className="block text-sm font-medium text-card-foreground">First Name</label>
                    <input
                      id="firstName"
                      type="text"
                      placeholder="e.g. John"
                      value={formData.firstName || ''}
                      onChange={e => handleInputChange('firstName', e.target.value)}
                      disabled={mode === 'settings'}
                      readOnly={mode === 'settings'}
                      className="mt-2 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
                    />
                  </div>
                  <div>
                    <label htmlFor="lastName" className="block text-sm font-medium text-card-foreground">Last Name</label>
                    <input
                      id="lastName"
                      type="text"
                      placeholder="e.g. Smith"
                      value={formData.lastName || ''}
                      onChange={e => handleInputChange('lastName', e.target.value)}
                      disabled={mode === 'settings'}
                      readOnly={mode === 'settings'}
                      className="mt-2 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
                    />
                  </div>
                </div>
              )
            : (
                <div>
                  <label htmlFor="bizName" className="block text-sm font-medium text-card-foreground">Business Name</label>
                  <input
                    id="bizName"
                    type="text"
                    placeholder="e.g. Glow & Go Hair Studio"
                    value={formData.businessName}
                    onChange={e => handleInputChange('businessName', e.target.value)}
                    disabled={mode === 'settings'}
                    readOnly={mode === 'settings'}
                    className="mt-2 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
                  />
                </div>
              )}

          <div>
            <label htmlFor="bizCategory" className="block text-sm font-medium text-card-foreground">Service Category</label>
            <select
              id="bizCategory"
              value={formData.businessCategory}
              onChange={e => handleInputChange('businessCategory', e.target.value)}
              disabled={mode === 'settings'}
              className="mt-2 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <option value="">Select Category</option>
              {listBusinessCategories().map(cat => (
                <option key={cat.id} value={cat.id}>{cat.display_name}</option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="country" className="block text-sm font-medium text-card-foreground">Country</label>
            <select
              id="country"
              value={formData.country}
              onChange={e => handleInputChange('country', e.target.value)}
              disabled={mode === 'settings'}
              className="mt-2 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {getEnabledCountriesForSelect().map(country => (
                <option key={country.value} value={country.value}>
                  {country.label}
                </option>
              ))}
            </select>
            <p className="mt-1 text-xs text-muted-foreground">
              We currently support businesses in these countries only. We're gradually expanding and more countries will be added soon.
            </p>
          </div>

          <div>
            <label htmlFor="timezone" className="block text-sm font-medium text-card-foreground">Business timezone</label>
            <select
              id="timezone"
              value={timezone}
              onChange={e => handleInputChange('timezone', e.target.value)}
              disabled={timezoneOptions.length === 1}
              className="mt-2 w-full rounded-md border border-input bg-background px-3 py-2 text-sm disabled:opacity-70"
            >
              {!timezone && <option value="" disabled>Select a timezone</option>}
              {timezoneOptions.map(option => (
                <option key={option} value={option}>
                  {option === 'UTC' ? 'UTC' : option.split('/').slice(1).join(' / ').replaceAll('_', ' ')}
                  {!countryTimezones.includes(option) && ' (current setting)'}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="bizPhone" className="block text-sm font-medium text-card-foreground">
              {formData.businessType === 'individual' ? 'Phone Number' : 'Business Phone'}
            </label>
            <input
              id="bizPhone"
              type="text"
              placeholder="+44 7123 456 789"
              value={formData.businessPhone}
              onChange={e => handleInputChange('businessPhone', e.target.value)}
              className="mt-2 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            />
          </div>

          <div>
            <label htmlFor="bizAbout" className="block text-sm font-medium text-card-foreground">Tell us about your business</label>
            <textarea
              id="bizAbout"
              rows={4}
              placeholder="e.g. ABC Clinic is a primary healthcare provider focused on general medicine, pediatrics, and preventive care. We serve families in the local community with comprehensive medical services."
              value={formData.businessAbout}
              onChange={e => handleInputChange('businessAbout', e.target.value)}
              className="mt-2 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            />
            <p className="mt-1 text-xs text-muted-foreground">
              This will be the first message customers see when they reach out to you on WhatsApp. Describe your business in 2-3 sentences.
            </p>
          </div>
        </div>
      </div>

      {/* Save button for settings mode */}
      {mode === 'settings' && (
        <div className="mt-6">
          <button
            onClick={save}
            disabled={isLoading || !timezone}
            className="rounded-md bg-primary px-4 py-2 text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isLoading ? 'Saving...' : 'Save Changes'}
          </button>
          {saveStatus === 'saving' && (
            <div className="mt-2 text-sm text-blue-600">💾 Saving...</div>
          )}
          {saveStatus === 'saved' && (
            <div className="mt-2 text-sm text-green-600">✅ Saved successfully</div>
          )}
          {saveStatus === 'error' && (
            <div className="mt-2 text-sm text-red-600">❌ Error saving data</div>
          )}
        </div>
      )}

      {error && <div className="mt-3 text-sm text-red-600">{error}</div>}
    </div>
  );
}
