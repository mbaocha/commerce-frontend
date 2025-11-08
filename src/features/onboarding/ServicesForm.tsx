'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';

import { formatPrice, getCurrencyFromCountry, getCurrencySymbol } from '@/utils/currency';

type Mode = 'onboarding' | 'settings';

export type Service = {
  name: string;
  role: string;
  price: string;
  duration: string;
  details: string;
  reservationFee: string;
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
      } catch (e) {
        // Ignore cache errors
      }
    }
    return 'GB';
  });
  const [form, setForm] = useState<Service>({
    name: '',
    role: '',
    price: '',
    duration: '',
    details: '',
    reservationFee: '',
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
    // Debug: incoming initial services
    console.log('[ServicesForm] mount initialServices len=', Array.isArray(initialServices) ? initialServices.length : 'undefined', 'mode=', mode);
    let cancelled = false;
    async function load() {
      // Load user's country only if not provided as prop and not already loaded from cache
      if (!countryProp && !countryLoadedRef.current) {
        try {
          const orgMod = await import('@/app/actions/organization');
          const orgResult = await orgMod.loadOrganization();
          if (!cancelled && orgResult?.success && orgResult.data?.country) {
            setUserCountry(orgResult.data.country);
            countryLoadedRef.current = true;
            // Cache country to prevent flicker on next mount
            if (mode === 'settings' && typeof window !== 'undefined') {
              try {
                sessionStorage.setItem('services_form_country', orgResult.data.country);
              } catch (e) {
                // Ignore cache errors
              }
            }
          }
        } catch (e) {
          console.error('Error loading organization country:', e);
        }
      } else if (countryProp) {
        // If country prop is provided, use it and cache it
        setUserCountry(countryProp);
        countryLoadedRef.current = true;
        if (mode === 'settings' && typeof window !== 'undefined') {
          try {
            sessionStorage.setItem('services_form_country', countryProp);
          } catch (e) {
            // Ignore cache errors
          }
        }
      }

      if (initialServices) {
        hasLoadedRef.current = true;
        return;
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
              console.log('[ServicesForm] using cached data, services len=', parsed.length);
              return; // Skip API call
            } catch (e) {
              console.error('Error parsing cached services:', e);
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
        const mod = await import('@/app/actions/services');
        const res = await mod.loadServices();
        console.log('[ServicesForm] loadServices result success=', res?.success, 'rows=', Array.isArray(res?.data) ? res.data.length : 'NA');
        if (!cancelled && res?.success) {
          const mappedServices = (res.data || []).map((s: any) => ({
            name: s.name ?? '',
            role: s.role ?? '',
            price: String(s.price ?? ''),
            duration: String((s.durationMinutes ?? s.duration) ?? ''),
            details: s.details ?? '',
            reservationFee: String(s.reservationFee ?? ''),
          }));
          setServices(mappedServices);
          onChange?.(mappedServices);
          hasLoadedRef.current = true;
          console.log('[ServicesForm] state set; services len=', mappedServices.length);

          // Cache the data
          if (mode === 'settings' && typeof window !== 'undefined') {
            try {
              sessionStorage.setItem(cacheKey, JSON.stringify(mappedServices));
              sessionStorage.setItem(cacheTimestampKey, Date.now().toString());
            } catch (e) {
              console.error('Error caching services:', e);
            }
          }
        }
      } catch (e: any) {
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
  }, [initialServices, mode, countryProp]);

  const title = useMemo(() => (
    mode === 'onboarding' ? 'Step 2: Add Your Services' : 'Services'
  ), [mode]);

  const subtitle = useMemo(() => (
    mode === 'onboarding' ? 'List services you offer with pricing and estimated duration.' : undefined
  ), [mode]);

  const setField = (field: keyof Service, value: string) => {
    setForm(prev => ({ ...prev, [field]: value }));
  };

  const openForm = () => {
    setForm({ name: '', role: '', price: '', duration: '', details: '', reservationFee: '' });
    setEditingIndex(null);
    setShowForm(true);
  };

  const editService = (index: number) => {
    setEditingIndex(index);
    setForm(services[index] ?? { name: '', role: '', price: '', duration: '', details: '', reservationFee: '' });
    setShowForm(true);
  };

  const saveService = async () => {
    const updated = editingIndex !== null
      ? services.map((s, i) => (i === editingIndex ? form : s))
      : [...services, form];

    setIsLoading(true);
    setError(null);
    try {
      setServices(updated);
      onChange?.(updated);
      // Persist immediately when user clicks Add/Update in the modal
      const mod = await import('@/app/actions/services');
      const res = await mod.saveServices(updated);
      if (!(res as any)?.success) {
        throw new Error((res as any)?.error || 'Failed to save services');
      }
      setSuccess(editingIndex !== null ? 'Service updated' : 'Service added');
      // Reset form and close modal
      setForm({ name: '', role: '', price: '', duration: '', details: '', reservationFee: '' });
      setEditingIndex(null);
      setShowForm(false);
    } catch (e: any) {
      setError(e?.message || 'Failed to save services');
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
        setServices(updated);
        onChange?.(updated);
        const mod = await import('@/app/actions/services');
        const res = await mod.saveServices(updated);
        if (!(res as any)?.success) {
          throw new Error((res as any)?.error || 'Failed to save services');
        }
        setSuccess('Service deleted');
      } catch (e: any) {
        setError(e?.message || 'Failed to delete service');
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
      if (onSubmit) {
        await onSubmit(services);
      } else {
        const mod = await import('@/app/actions/services');
        await mod.saveServices(services);
      }
      setSuccess('Services saved successfully');
    } catch (e: any) {
      setError(e?.message || 'Failed to save services');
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
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Role</th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Price</th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Duration (mins)</th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Payment</th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Details</th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {services.map((s, i) => {
              const sPrice = Number.parseFloat(s.price || '0');
              const sReserve = Number.parseFloat(s.reservationFee || '0');
              const sBalance = sPrice - sReserve;
              return (
                <tr key={`${s.name}-${i}`}>
                  <td className="px-3 py-2 text-card-foreground">{s.name || 'Service name'}</td>
                  <td className="px-3 py-2 text-card-foreground">{s.role || 'Role'}</td>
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
                      <button onClick={() => editService(i)} className="rounded px-2 py-1 text-sm text-blue-600 hover:bg-blue-50 hover:text-blue-800">Edit</button>
                      <button onClick={() => deleteService(i)} className="rounded px-2 py-1 text-sm text-red-600 hover:bg-red-50 hover:text-red-800">Delete</button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="mt-6 flex gap-3">
        <button onClick={openForm} className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground ring-offset-background transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50">
          Add Service
        </button>
      </div>

      {showForm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-50">
          <div className="mx-4 max-h-[90vh] w-full max-w-md overflow-y-auto rounded-lg border border-border bg-background p-6">
            <h3 className="mb-4 text-lg font-semibold">{editingIndex !== null ? 'Edit Service' : 'Add New Service'}</h3>

            <div className="space-y-4">
              <div>
                <label className="mb-1 block text-sm font-medium">Service Name</label>
                <input type="text" value={form.name} onChange={e => setField('name', e.target.value)} className="w-full rounded-md border border-input bg-background px-3 py-2" placeholder="Enter service name" />
              </div>

              <div>
                <label className="mb-1 block text-sm font-medium">Role</label>
                <input type="text" value={form.role} onChange={e => setField('role', e.target.value)} className="w-full rounded-md border border-input bg-background px-3 py-2" placeholder="Enter role" />
              </div>

              <div>
                <label className="mb-1 block text-sm font-medium">Price</label>
                <input type="number" value={form.price} onChange={e => setField('price', e.target.value)} className="w-full rounded-md border border-input bg-background px-3 py-2" placeholder="Enter price" />
              </div>

              <div>
                <label className="mb-1 block text-sm font-medium">Duration (minutes)</label>
                <input type="number" value={form.duration} onChange={e => setField('duration', e.target.value)} className="w-full rounded-md border border-input bg-background px-3 py-2" placeholder="Enter duration" />
              </div>

              <div>
                <label className="mb-1 block text-sm font-medium">Details</label>
                <textarea value={form.details} onChange={e => setField('details', e.target.value)} className="w-full rounded-md border border-input bg-background px-3 py-2" placeholder="Enter details" rows={3} />
              </div>
            </div>

            <div className="mt-4 border-t pt-4">
              <h4 className="mb-3 text-sm font-medium text-card-foreground">Payment Configuration</h4>

              <div className="space-y-4">
                <div>
                  <label className="mb-1 block text-sm font-medium text-card-foreground">Reservation Fee</label>
                  <div className="flex items-center gap-2">
                    <span className="text-sm text-muted-foreground">{getCurrencySymbol(userCurrency)}</span>
                    <input type="number" min="0" step="0.01" value={form.reservationFee || ''} onChange={e => setField('reservationFee', e.target.value)} className="w-32 rounded-md border border-input bg-background px-3 py-2" placeholder="0.00" />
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
              <button onClick={saveService} disabled={isLoading} className="flex-1 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50">
                {isLoading ? 'Saving...' : (editingIndex !== null ? 'Update Service' : 'Add Service')}
              </button>
              <button onClick={() => setShowForm(false)} disabled={isLoading} className="flex-1 rounded-md bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground hover:bg-secondary/80 disabled:cursor-not-allowed disabled:opacity-50">
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      <div className={`mt-6 ${mode === 'onboarding' ? '' : 'flex gap-3'}`}>
        {mode === 'settings' && (
          <button onClick={save} disabled={isLoading} className="rounded-md bg-secondary px-4 py-2 text-sm text-secondary-foreground hover:bg-secondary/80 disabled:opacity-50">
            {isLoading ? 'Saving…' : 'Save Services'}
          </button>
        )}
      </div>

      {error && <div className="mt-3 text-sm text-red-600">{error}</div>}
      {success && <div className="mt-3 text-sm text-green-600">{success}</div>}
    </div>
  );
}
