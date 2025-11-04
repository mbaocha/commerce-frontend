'use client';

import React, { useEffect, useMemo, useState, useRef } from 'react';
import { getCurrencyFromCountry, formatPrice, getCurrencySymbol } from '@/utils/currency';

type Mode = 'onboarding' | 'settings';

export interface Service {
  name: string;
  role: string;
  price: string;
  duration: string;
  details: string;
  reservationFee: string;
}

interface ServicesFormProps {
  initialServices?: Service[];
  mode?: Mode;
  onChange?: (services: Service[]) => void;
  onSubmit?: (services: Service[]) => Promise<void> | void;
  country?: string; // Country from parent component (e.g., dashboard formData.country)
}

export default function ServicesForm(props: ServicesFormProps) {
  const { initialServices, mode = 'settings', onChange, onSubmit, country: countryProp } = props;

  const [services, setServices] = useState<Service[]>(initialServices || []);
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
          const age = Date.now() - parseInt(cachedTimestamp, 10);
          if (age < cacheTTL && !cancelled) {
            try {
              const parsed = JSON.parse(cachedData);
              setServices(parsed);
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
        if (!cancelled) setError('Failed to load services');
      } finally {
        if (!cancelled) setIsLoading(false);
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

  const price = parseFloat(form.price || '0');
  const reserve = parseFloat(form.reservationFee || '0');
  const balance = price - reserve;
  const userCurrency = getCurrencyFromCountry(userCountry);

  return (
    <div className="bg-card border border-border rounded-lg p-6">
      {mode === 'onboarding' && subtitle && (
        <header className="mb-6">
          <h1 className="text-xl font-semibold text-foreground">{title}</h1>
          <p className="text-muted-foreground mt-1">{subtitle}</p>
        </header>
      )}
      {mode === 'settings' && <h3 className="text-lg font-semibold text-foreground mb-4">{title}</h3>}

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-muted">
            <tr className="border-b border-border">
              <th className="text-left font-medium px-3 py-2 text-muted-foreground">Service</th>
              <th className="text-left font-medium px-3 py-2 text-muted-foreground">Role</th>
              <th className="text-left font-medium px-3 py-2 text-muted-foreground">Price</th>
              <th className="text-left font-medium px-3 py-2 text-muted-foreground">Duration (mins)</th>
              <th className="text-left font-medium px-3 py-2 text-muted-foreground">Payment</th>
              <th className="text-left font-medium px-3 py-2 text-muted-foreground">Details</th>
              <th className="text-left font-medium px-3 py-2 text-muted-foreground">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {services.map((s, i) => {
              const sPrice = parseFloat(s.price || '0');
              const sReserve = parseFloat(s.reservationFee || '0');
              const sBalance = sPrice - sReserve;
              return (
                <tr key={`${s.name}-${i}`}>
                  <td className="px-3 py-2 text-card-foreground">{s.name || 'Service name'}</td>
                  <td className="px-3 py-2 text-card-foreground">{s.role || 'Role'}</td>
                  <td className="px-3 py-2 text-card-foreground">{s.price ? formatPrice(parseFloat(s.price) * 100, userCurrency) : 'Price'}</td>
                  <td className="px-3 py-2 text-card-foreground">{s.duration ? `${s.duration} mins` : 'Duration'}</td>
                  <td className="px-3 py-2 text-card-foreground">
                    <div className="flex flex-col gap-1">
                      <div className="text-sm font-medium">Total: {formatPrice(sPrice * 100, userCurrency)}</div>
                      <div className="text-xs text-muted-foreground">Reserve: {formatPrice(sReserve * 100, userCurrency)}</div>
                      {sBalance > 0 && (
                        <div className="text-xs text-muted-foreground">Balance: {formatPrice(sBalance * 100, userCurrency)}</div>
                      )}
                    </div>
                  </td>
                  <td className="px-3 py-2 text-card-foreground">{s.details || 'Details'}</td>
                  <td className="px-3 py-2">
                    <div className="flex gap-2">
                      <button onClick={() => editService(i)} className="text-blue-600 hover:text-blue-800 text-sm px-2 py-1 rounded hover:bg-blue-50">Edit</button>
                      <button onClick={() => deleteService(i)} className="text-red-600 hover:text-red-800 text-sm px-2 py-1 rounded hover:bg-red-50">Delete</button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="mt-6 flex gap-3">
        <button onClick={openForm} className="inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 bg-primary text-primary-foreground hover:bg-primary/90 h-10 px-4 py-2">
          Add Service
        </button>
      </div>

      {showForm && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-background rounded-lg border border-border p-6 w-full max-w-md mx-4 max-h-[90vh] overflow-y-auto">
            <h3 className="text-lg font-semibold mb-4">{editingIndex !== null ? 'Edit Service' : 'Add New Service'}</h3>
            
            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium mb-1">Service Name</label>
                <input type="text" value={form.name} onChange={(e) => setField('name', e.target.value)} className="w-full px-3 py-2 border border-input rounded-md bg-background" placeholder="Enter service name" />
              </div>
              
              <div>
                <label className="block text-sm font-medium mb-1">Role</label>
                <input type="text" value={form.role} onChange={(e) => setField('role', e.target.value)} className="w-full px-3 py-2 border border-input rounded-md bg-background" placeholder="Enter role" />
              </div>
              
              <div>
                <label className="block text-sm font-medium mb-1">Price</label>
                <input type="number" value={form.price} onChange={(e) => setField('price', e.target.value)} className="w-full px-3 py-2 border border-input rounded-md bg-background" placeholder="Enter price" />
              </div>
              
              <div>
                <label className="block text-sm font-medium mb-1">Duration (minutes)</label>
                <input type="number" value={form.duration} onChange={(e) => setField('duration', e.target.value)} className="w-full px-3 py-2 border border-input rounded-md bg-background" placeholder="Enter duration" />
              </div>
              
              <div>
                <label className="block text-sm font-medium mb-1">Details</label>
                <textarea value={form.details} onChange={(e) => setField('details', e.target.value)} className="w-full px-3 py-2 border border-input rounded-md bg-background" placeholder="Enter details" rows={3} />
              </div>
            </div>

            <div className="border-t pt-4 mt-4">
              <h4 className="text-sm font-medium mb-3 text-card-foreground">Payment Configuration</h4>
              
              <div className="space-y-4">
                <div>
                  <label className="block text-sm font-medium mb-1 text-card-foreground">Reservation Fee</label>
                  <div className="flex items-center gap-2">
                    <span className="text-sm text-muted-foreground">{getCurrencySymbol(userCurrency)}</span>
                    <input type="number" min="0" step="0.01" value={form.reservationFee || ''} onChange={(e) => setField('reservationFee', e.target.value)} className="w-32 px-3 py-2 border border-input rounded-md bg-background" placeholder="0.00" />
                    <span className="text-sm text-muted-foreground">to secure booking</span>
                  </div>
                  <p className="text-xs text-muted-foreground mt-1">
                    Customer pays {formatPrice(reserve * 100, userCurrency)} reservation fee, remaining {formatPrice(balance * 100, userCurrency)} due on service day
                  </p>
                </div>
              </div>
            </div>
            
            <div className="flex gap-3 mt-6">
              <button onClick={saveService} disabled={isLoading} className="flex-1 bg-primary text-primary-foreground hover:bg-primary/90 px-4 py-2 rounded-md text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed">
                {isLoading ? 'Saving...' : (editingIndex !== null ? 'Update Service' : 'Add Service')}
              </button>
              <button onClick={() => setShowForm(false)} disabled={isLoading} className="flex-1 bg-secondary text-secondary-foreground hover:bg-secondary/80 px-4 py-2 rounded-md text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed">
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      <div className={`mt-6 ${mode === 'onboarding' ? '' : 'flex gap-3'}`}>
        {mode === 'settings' && (
          <button onClick={save} disabled={isLoading} className="px-4 py-2 text-sm rounded-md bg-secondary text-secondary-foreground hover:bg-secondary/80 disabled:opacity-50">
            {isLoading ? 'Saving…' : 'Save Services'}
          </button>
        )}
      </div>

      {error && <div className="mt-3 text-sm text-red-600">{error}</div>}
      {success && <div className="mt-3 text-sm text-green-600">{success}</div>}
    </div>
  );
}


