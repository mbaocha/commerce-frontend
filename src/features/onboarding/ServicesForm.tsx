'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';

import {
  type BusinessFamilySummary,
  getGlobalConfig,
} from '@/config/globalConfig';
import { getBusinessTypeForOrg } from '@/utils/businessType';
import { formatPrice, getCurrencyFromCountry, getCurrencySymbol } from '@/utils/currency';

type Mode = 'onboarding' | 'settings';

export type Service = {
  id?: number;
  name: string;
  price: string;
  duration: string;
  details: string;
  reservationFee: string;
  canonicalKey?: string;
};

type ServicesFormProps = {
  initialServices?: Service[];
  mode?: Mode;
  onChange?: (services: Service[]) => void;
  onSubmit?: (services: Service[]) => Promise<void> | void;
  country?: string; // Country from parent component (e.g., dashboard formData.country)
};

export default function ServicesForm(props: ServicesFormProps) {
  const { initialServices, mode = 'settings', onChange, onSubmit, country: countryProp } = props;

  const [services, setServices] = useState<Service[]>(initialServices || []);
  const [familyOptions, setFamilyOptions] = useState<BusinessFamilySummary[]>([]);
  const [businessType, setBusinessType] = useState<string | null>(null);
  const [businessCategoryId, setBusinessCategoryId] = useState<string | null>(null);

  useEffect(() => {
    if (initialServices) {
      onChange?.(initialServices);
    } else {
      onChange?.([]);
    }
  }, [initialServices, onChange]);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  // Track if country has been loaded to prevent flicker
  const countryLoadedRef = useRef(false);
  const [userCountry, setUserCountry] = useState<string>(() => {
    // Try to get country from cache first to prevent flicker
    if (mode === 'settings' && typeof window !== 'undefined') {
      try {
        const cachedCountry = sessionStorage.getItem('services_form_country');
        if (cachedCountry) {
          countryLoadedRef.current = true;
          return cachedCountry;
        }
      } catch {
        // Ignore cache errors
      }
    }
    return 'GB';
  });
  const [form, setForm] = useState<Service>({
    name: '',
    price: '',
    duration: '',
    details: '',
    reservationFee: '',
    canonicalKey: '',
  });

  // Update country when prop changes
  useEffect(() => {
    if (countryProp) {
      setUserCountry(countryProp);
    }
  }, [countryProp]);

  // Use ref to track if we've loaded to prevent duplicate loads on remount
  const hasLoadedRef = useRef(false);
  const cacheKey = 'services_form_data';
  const cacheTimestampKey = 'services_form_timestamp';
  const cacheTTL = 30000; // 30 seconds

  useEffect(() => {
    let cancelled = false;
    async function load() {
      // Always load organization to get businessCategoryId for family loading
      try {
        const orgMod = await import('@/app/actions/organization');
        const orgResult = await orgMod.loadOrganization();
        if (!cancelled && orgResult?.success && orgResult.data) {
          // Load country if not provided as prop and not already loaded from cache
          if (!countryProp && !countryLoadedRef.current && orgResult.data.country) {
            setUserCountry(orgResult.data.country);
            countryLoadedRef.current = true;
            // Cache country to prevent flicker on next mount
            if (mode === 'settings' && typeof window !== 'undefined') {
              try {
                sessionStorage.setItem('services_form_country', orgResult.data.country);
              } catch {
                // Ignore cache errors
              }
            }
          }

          // Always derive business type and load families if applicable
          const derivedType = getBusinessTypeForOrg(orgResult.data) ?? null;
          setBusinessType(derivedType);
          setBusinessCategoryId(orgResult.data.businessCategoryId ?? null);
          if (derivedType === 'services' && orgResult.data.businessCategoryId) {
            const config = getGlobalConfig();
            const families = (config as any)?.business_categories?.[orgResult.data.businessCategoryId]?.families ?? {};
            const options: BusinessFamilySummary[] = Object.entries(families).map(([id, def]: [string, any]) => ({
              id,
              display_name: def.display_name,
            }));
            setFamilyOptions(options);
          } else {
            setFamilyOptions([]);
          }
        }
      } catch (error) {
        console.error('Error loading organization:', error);
      }

      // Handle country prop if provided
      if (countryProp && !countryLoadedRef.current) {
        setUserCountry(countryProp);
        countryLoadedRef.current = true;
        if (mode === 'settings' && typeof window !== 'undefined') {
          try {
            sessionStorage.setItem('services_form_country', countryProp);
          } catch {
            // Ignore cache errors
          }
        }
      }

      if (initialServices) {
        hasLoadedRef.current = true;
      }

      // Check cache first (only in settings mode to avoid remount refetch)
      if (mode === 'settings' && typeof window !== 'undefined') {
        const cachedData = sessionStorage.getItem(cacheKey);
        const cachedTimestamp = sessionStorage.getItem(cacheTimestampKey);

        if (cachedData && cachedTimestamp) {
          const age = Date.now() - Number.parseInt(cachedTimestamp, 10);
          if (age < cacheTTL && !cancelled) {
            try {
              const parsed = JSON.parse(cachedData);
              setServices(parsed);
              onChange?.(parsed);
              setIsLoading(false);
              hasLoadedRef.current = true;
              return; // Skip API call
            } catch {
              // ignore parse errors
            }
          }
        }

        // Prevent duplicate loads if already loaded in this session
        if (hasLoadedRef.current) {
          return;
        }
      }

      // Always fetch fresh services to ensure latest data
      setIsLoading(true);
      setError(null);
      try {
        const mod = await import('@/app/actions/services');
        const servicesRes = await mod.loadServices();
        if (!cancelled && servicesRes?.success) {
          const mappedServices = (servicesRes.data || []).map((s: any) => ({
            id: s.id,
            name: s.name ?? '',
            price: String(s.price ?? ''),
            duration: String((s.durationMinutes ?? s.duration) ?? ''),
            details: s.details ?? '',
            reservationFee: String(s.reservationFee ?? ''),
            canonicalKey: s.canonicalKey ?? '',
          }));
          setServices(mappedServices);
          onChange?.(mappedServices);
          hasLoadedRef.current = true;

          // Cache the data
          if (mode === 'settings' && typeof window !== 'undefined') {
            try {
              sessionStorage.setItem(cacheKey, JSON.stringify(mappedServices));
              sessionStorage.setItem(cacheTimestampKey, Date.now().toString());
            } catch {
              // ignore cache errors
            }
          }
        }
      } catch {
        if (!cancelled) {
          setError('Failed to load services');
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
  }, [initialServices, mode, countryProp, onChange]);

  const title = useMemo(() => (
    mode === 'onboarding' ? 'Step 2: Add Your Services' : 'Services'
  ), [mode]);

  const subtitle = useMemo(() => (
    mode === 'onboarding' ? 'List services you offer with pricing and estimated duration.' : undefined
  ), [mode]);

  const setField = (field: keyof Service, value: string) => {
    setForm(prev => ({ ...prev, [field]: value }));
  };

  const resolveFamilyLabel = (key?: string | null) => {
    if (!key) {
      return 'Unmapped (legacy)';
    }
    const match = familyOptions.find(f => f.id === key);
    return match?.display_name ?? key;
  };

  const requiresCanonical = useMemo(
    () => businessType === 'services' && familyOptions.length > 0,
    [businessType, familyOptions.length],
  );

  const validFamilyKeySet = useMemo(
    () => new Set(familyOptions.map(f => f.id)),
    [familyOptions],
  );

  const servicesMissingCanonical = useMemo(
    () => services.filter(s =>
      !s.canonicalKey
      || s.canonicalKey.trim() === ''
      || (familyOptions.length > 0 && !validFamilyKeySet.has(s.canonicalKey)),
    ),
    [services, familyOptions, validFamilyKeySet],
  );

  const openForm = () => {
    setForm({
      name: '',
      price: '',
      duration: '',
      details: '',
      reservationFee: '',
      canonicalKey: '',
    });
    setEditingIndex(null);
    setShowForm(true);
  };

  const editService = (index: number) => {
    setEditingIndex(index);
    setForm(services[index] ?? {
      name: '',
      price: '',
      duration: '',
      details: '',
      reservationFee: '',
      canonicalKey: '',
    });
    setShowForm(true);
  };

  const saveService = async () => {
    if (requiresCanonical && !form.canonicalKey) {
      setError('Select a service type to continue.');
      return;
    }

    const updated = editingIndex !== null
      ? services.map((s, i) => (i === editingIndex ? form : s))
      : [...services, form];

    setIsLoading(true);
    setError(null);
    try {
      // Persist immediately when user clicks Add/Update in the modal
      const mod = await import('@/app/actions/services');
      const res = await mod.saveServices(updated);
      if (!(res as any)?.success) {
        throw new Error((res as any)?.error || 'Failed to save services');
      }

      // Clear cache to force fresh reload
      if (mode === 'settings' && typeof window !== 'undefined') {
        try {
          sessionStorage.removeItem(cacheKey);
          sessionStorage.removeItem(cacheTimestampKey);
        } catch {
          // Ignore cache errors
        }
      }

      // Reload services from database to get fresh data with IDs
      const servicesRes = await mod.loadServices();
      if (servicesRes?.success && Array.isArray(servicesRes.data)) {
        const mappedServices = (servicesRes.data || []).map((s: any) => ({
          id: s.id,
          name: s.name ?? '',
          price: String(s.price ?? ''),
          duration: String((s.durationMinutes ?? s.duration) ?? ''),
          details: s.details ?? '',
          reservationFee: String(s.reservationFee ?? ''),
          canonicalKey: s.canonicalKey ?? '',
        }));
        setServices(mappedServices);
        onChange?.(mappedServices);
        hasLoadedRef.current = false; // Reset to allow future reloads
      }

      setSuccess(editingIndex !== null ? 'Service updated' : 'Service added');
      // Reset form and close modal
      setForm({
        name: '',
        price: '',
        duration: '',
        details: '',
        reservationFee: '',
        canonicalKey: '',
      });
      setEditingIndex(null);
      setShowForm(false);
    } catch (error: any) {
      setError(error?.message || 'Failed to save services');
    } finally {
      setIsLoading(false);
    }
  };

  const deleteService = (index: number) => {
    const doDelete = async () => {
      const updated = services.filter((_, i) => i !== index);
      setIsLoading(true);
      setError(null);
      try {
        const mod = await import('@/app/actions/services');
        const res = await mod.saveServices(updated);
        if (!(res as any)?.success) {
          throw new Error((res as any)?.error || 'Failed to save services');
        }

        // Clear cache to force fresh reload
        if (mode === 'settings' && typeof window !== 'undefined') {
          try {
            sessionStorage.removeItem(cacheKey);
            sessionStorage.removeItem(cacheTimestampKey);
          } catch {
            // Ignore cache errors
          }
        }

        // Reload services from database to get fresh data
        const servicesRes = await mod.loadServices();
        if (servicesRes?.success && Array.isArray(servicesRes.data)) {
          const mappedServices = (servicesRes.data || []).map((s: any) => ({
            id: s.id,
            name: s.name ?? '',
            price: String(s.price ?? ''),
            duration: String((s.durationMinutes ?? s.duration) ?? ''),
            details: s.details ?? '',
            reservationFee: String(s.reservationFee ?? ''),
            canonicalKey: s.canonicalKey ?? '',
          }));
          setServices(mappedServices);
          onChange?.(mappedServices);
          hasLoadedRef.current = false; // Reset to allow future reloads
        }

        setSuccess('Service deleted');
      } catch (error: any) {
        setError(error?.message || 'Failed to delete service');
      } finally {
        setIsLoading(false);
      }
    };
    void doDelete();
  };

  const save = async () => {
    setIsLoading(true);
    setError(null);
    setSuccess(null);
    try {
      if (requiresCanonical) {
        const invalid = services.find(
          s => !s.canonicalKey || s.canonicalKey.trim() === '' || !validFamilyKeySet.has(s.canonicalKey),
        );
        if (invalid) {
          setIsLoading(false);
          setError(`"${invalid.name || 'A service'}" has an invalid or missing service type. Edit it and select a valid type.`);
          return;
        }
      }

      if (onSubmit) {
        await onSubmit(services);
      } else {
        const mod = await import('@/app/actions/services');
        await mod.saveServices(services);
      }
      setSuccess('Services saved successfully');
    } catch (error: any) {
      setError(error?.message || 'Failed to save services');
    } finally {
      setIsLoading(false);
    }
  };

  const price = Number.parseFloat(form.price || '0');
  const reserve = Number.parseFloat(form.reservationFee || '0');
  const balance = price - reserve;
  const userCurrency = getCurrencyFromCountry(userCountry);

  return (
    <div className="rounded-lg border border-border bg-card p-6">
      {servicesMissingCanonical.length > 0 && (
        <div className="mb-4 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
          <div className="flex items-start gap-2">
            <span className="mt-0.5 text-lg">⚠️</span>
            <div>
              <div className="font-semibold">Action needed: add service types</div>
              <div>
                {servicesMissingCanonical.length}
                {' '}
                service(s) are missing a service type. Select a type for each service before configuring bookings.
              </div>
            </div>
          </div>
        </div>
      )}

      {mode === 'onboarding' && subtitle && (
        <header className="mb-6">
          <h1 className="text-xl font-semibold text-foreground">{title}</h1>
          <p className="mt-1 text-muted-foreground">{subtitle}</p>
        </header>
      )}
      {mode === 'settings' && <h3 className="mb-4 text-lg font-semibold text-foreground">{title}</h3>}

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-muted">
            <tr className="border-b border-border">
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Service</th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Type</th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Price</th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Duration (mins)</th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Payment</th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Details</th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {services.map((s, i) => {
              const rowKey = s.id ? `id-${s.id}` : `idx-${i}`;
              const sPrice = Number.parseFloat(s.price || '0');
              const sReserve = Number.parseFloat(s.reservationFee || '0');
              const sBalance = sPrice - sReserve;
              return (
                <tr key={rowKey}>
                  <td className="px-3 py-2 text-card-foreground">{s.name || 'Service name'}</td>
                  <td className="px-3 py-2 text-card-foreground">
                    <div className="flex items-center gap-2">
                      <span>{resolveFamilyLabel(s.canonicalKey)}</span>
                      {(!s.canonicalKey || (familyOptions.length > 0 && !validFamilyKeySet.has(s.canonicalKey!))) && (
                        <span className="rounded bg-amber-100 px-2 py-0.5 text-[11px] font-semibold uppercase text-amber-700">
                          {s.canonicalKey ? 'Invalid type' : 'Missing type'}
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-3 py-2 text-card-foreground">{s.price ? formatPrice(Number.parseFloat(s.price) * 100, userCurrency) : 'Price'}</td>
                  <td className="px-3 py-2 text-card-foreground">{s.duration ? `${s.duration} mins` : 'Duration'}</td>
                  <td className="px-3 py-2 text-card-foreground">
                    <div className="flex flex-col gap-1">
                      <div className="text-sm font-medium">
                        Total:
                        {formatPrice(sPrice * 100, userCurrency)}
                      </div>
                      <div className="text-xs text-muted-foreground">
                        Reserve:
                        {formatPrice(sReserve * 100, userCurrency)}
                      </div>
                      {sBalance > 0 && (
                        <div className="text-xs text-muted-foreground">
                          Balance:
                          {formatPrice(sBalance * 100, userCurrency)}
                        </div>
                      )}
                    </div>
                  </td>
                  <td className="px-3 py-2 text-card-foreground">{s.details || 'Details'}</td>
                  <td className="px-3 py-2">
                    <div className="flex gap-2">
                      <button type="button" onClick={() => editService(i)} className="rounded px-2 py-1 text-sm text-blue-600 hover:bg-blue-50 hover:text-blue-800">Edit</button>
                      <button type="button" onClick={() => deleteService(i)} className="rounded px-2 py-1 text-sm text-red-600 hover:bg-red-50 hover:text-red-800">Delete</button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="mt-6 flex gap-3">
        <button type="button" onClick={openForm} className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground ring-offset-background transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50">
          Add Service
        </button>
      </div>

      {showForm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
          <div className="mx-4 max-h-[90vh] w-full max-w-md overflow-y-auto rounded-lg border border-border bg-background p-6">
            <h3 className="mb-4 text-lg font-semibold">{editingIndex !== null ? 'Edit Service' : 'Add New Service'}</h3>

            <div className="space-y-4">
              <div>
                <label className="mb-1 block text-sm font-medium" htmlFor="service-name">Service Name</label>
                <input id="service-name" type="text" value={form.name} onChange={event => setField('name', event.target.value)} className="w-full rounded-md border border-input bg-background px-3 py-2" placeholder="Enter service name" />
              </div>

              <div>
                <label className="mb-1 block text-sm font-medium" htmlFor="service-family">
                  Service Type
                  {familyOptions.length > 0 && <span className="text-red-500">*</span>}
                </label>
                <select
                  id="service-family"
                  value={form.canonicalKey || ''}
                  onChange={event => setField('canonicalKey', event.target.value)}
                  className="w-full rounded-md border border-input bg-background px-3 py-2"
                  disabled={familyOptions.length === 0}
                >
                  <option value="">
                    {!businessCategoryId || !businessType || businessType !== 'services'
                      ? 'Set business category to load types'
                      : 'Select service type'}
                  </option>
                  {familyOptions.map(option => (
                    <option key={option.id} value={option.id}>
                      {option.display_name}
                    </option>
                  ))}
                </select>
                {familyOptions.length === 0 && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    Service types load automatically from your business category. Legacy services remain usable.
                  </p>
                )}
              </div>

              <div>
                <label className="mb-1 block text-sm font-medium" htmlFor="service-price">Price</label>
                <input id="service-price" type="number" value={form.price} onChange={event => setField('price', event.target.value)} className="w-full rounded-md border border-input bg-background px-3 py-2" placeholder="Enter price" />
              </div>

              <div>
                <label className="mb-1 block text-sm font-medium" htmlFor="service-duration">Duration (minutes)</label>
                <input id="service-duration" type="number" value={form.duration} onChange={event => setField('duration', event.target.value)} className="w-full rounded-md border border-input bg-background px-3 py-2" placeholder="Enter duration" />
              </div>

              <div>
                <label className="mb-1 block text-sm font-medium" htmlFor="service-details">Details</label>
                <textarea id="service-details" value={form.details} onChange={event => setField('details', event.target.value)} className="w-full rounded-md border border-input bg-background px-3 py-2" placeholder="Enter details" rows={3} />
              </div>
            </div>

            <div className="mt-4 border-t pt-4">
              <h4 className="mb-3 text-sm font-medium text-card-foreground">Payment Configuration</h4>

              <div className="space-y-4">
                <div>
                  <label className="mb-1 block text-sm font-medium text-card-foreground" htmlFor="service-reservation-fee">Reservation Fee</label>
                  <div className="flex items-center gap-2">
                    <span className="text-sm text-muted-foreground">{getCurrencySymbol(userCurrency)}</span>
                    <input id="service-reservation-fee" type="number" min="0" step="0.01" value={form.reservationFee || ''} onChange={event => setField('reservationFee', event.target.value)} className="w-32 rounded-md border border-input bg-background px-3 py-2" placeholder="0.00" />
                    <span className="text-sm text-muted-foreground">to secure booking</span>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Customer pays
                    {' '}
                    {formatPrice(reserve * 100, userCurrency)}
                    {' '}
                    reservation fee, remaining
                    {' '}
                    {formatPrice(balance * 100, userCurrency)}
                    {' '}
                    due on service day
                  </p>
                </div>
              </div>
            </div>

            <div className="mt-6 flex gap-3">
              <button type="button" onClick={saveService} disabled={isLoading} className="flex-1 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50">
                {isLoading ? 'Saving...' : (editingIndex !== null ? 'Update Service' : 'Add Service')}
              </button>
              <button type="button" onClick={() => setShowForm(false)} disabled={isLoading} className="flex-1 rounded-md bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground hover:bg-secondary/80 disabled:cursor-not-allowed disabled:opacity-50">
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      <div className={`mt-6 ${mode === 'onboarding' ? '' : 'flex gap-3'}`}>
        {mode === 'settings' && (
          <button type="button" onClick={save} disabled={isLoading} className="rounded-md bg-secondary px-4 py-2 text-sm text-secondary-foreground hover:bg-secondary/80 disabled:opacity-50">
            {isLoading ? 'Saving…' : 'Save Services'}
          </button>
        )}
      </div>

      {error && <div className="mt-3 text-sm text-red-600">{error}</div>}
      {success && <div className="mt-3 text-sm text-green-600">{success}</div>}
    </div>
  );
}
