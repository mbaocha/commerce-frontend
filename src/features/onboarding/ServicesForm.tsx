'use client';

import React, { useEffect, useId, useMemo, useRef, useState } from 'react';

import {
  getBusinessTypeForCategory,
  isTemplateFreeServiceCategory,
  listFamiliesForBusinessCategory,
} from '@/config/globalConfig';
import { formatPrice, getCurrencyFromCountry, getCurrencySymbol } from '@/utils/currency';
import { categoryKey } from '@/utils/serviceCategory';

type Mode = 'onboarding' | 'settings';

export type Service = {
  id?: number;
  name: string;
  price: string;
  duration: string;
  details: string;
  reservationFee: string;
  canonicalKey?: string;
  category?: string | null;
};

type ServicesFormProps = {
  initialServices?: Service[];
  businessCategoryId?: string;
  mode?: Mode;
  onChange?: (services: Service[]) => void;
  onSubmit?: (services: Service[]) => Promise<void> | void;
  country?: string; // Country from parent component (e.g., dashboard formData.country)
};

const uncategorized = 'Uncategorized';
const categoryInputClass = 'rounded-md border border-input bg-background px-3 py-2 text-sm';

function servicePayload(service: Service, includeCategory = false) {
  const { category, ...fields } = service;
  return includeCategory ? { ...fields, category: category ?? null } : fields;
}

function CategoryNameForm({ name, onSave, onCancel }: {
  name?: string;
  onSave: (name: string) => Promise<void>;
  onCancel: () => void;
}) {
  const id = useId();
  const [value, setValue] = useState(name ?? '');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  return (
    <form
      className="my-2 space-y-2"
      onSubmit={async (event) => {
        event.preventDefault();
        setSaving(true);
        setError('');
        try {
          await onSave(value);
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : 'Could not save category');
        } finally {
          setSaving(false);
        }
      }}
    >
      <label htmlFor={id} className="block text-sm">Category name</label>
      <div className="flex flex-wrap gap-2">
        <input id={id} value={value} onChange={event => setValue(event.target.value)} maxLength={64} required className={categoryInputClass} />
        <button type="submit" disabled={saving} className="rounded-md bg-primary px-3 text-sm text-primary-foreground">{name ? 'Save category' : 'Create category'}</button>
        <button type="button" onClick={onCancel} disabled={saving} className="rounded-md px-2 text-sm">Cancel</button>
      </div>
      {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
    </form>
  );
}

export default function ServicesForm(props: ServicesFormProps) {
  const { initialServices, mode = 'settings', onChange, onSubmit, country: countryProp, businessCategoryId: categoryProp } = props;

  const [services, setServices] = useState<Service[]>(initialServices || []);
  const [categories, setCategories] = useState<string[]>([]);
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [categoryChanged, setCategoryChanged] = useState(false);
  const [categoryEditor, setCategoryEditor] = useState<{ location: 'service' | 'settings'; name?: string } | null>(null);
  const categoryId = useId();
  const categoryFilterId = useId();
  const [loadedCategoryId, setLoadedCategoryId] = useState<string | null>(null);
  const businessCategoryId = categoryProp ?? loadedCategoryId;
  const businessType = getBusinessTypeForCategory(businessCategoryId);
  const familyOptions = useMemo(
    () => businessType === 'services' ? listFamiliesForBusinessCategory(businessCategoryId) : [],
    [businessType, businessCategoryId],
  );

  useEffect(() => {
    if (initialServices) {
      onChange?.(initialServices.map(service => servicePayload(service)));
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

          setLoadedCategoryId(orgResult.data.businessCategoryId ?? null);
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

      // Always fetch fresh services to ensure latest data
      setIsLoading(true);
      setError(null);
      try {
        const mod = await import('@/app/actions/services');
        const [servicesRes, categoryResult] = await Promise.all([mod.loadServices(), mod.loadServiceCategories()]);
        if (!cancelled && categoryResult.success) {
          setCategories(categoryResult.categories);
        }
        if (!cancelled && servicesRes?.success) {
          const mappedServices = (servicesRes.data || []).map((s: any) => ({
            id: s.id,
            name: s.name ?? '',
            price: String(s.price ?? ''),
            duration: String((s.durationMinutes ?? s.duration) ?? ''),
            details: s.details ?? '',
            reservationFee: String(s.reservationFee ?? ''),
            canonicalKey: s.canonicalKey ?? '',
            category: s.category ?? null,
          }));
          setServices(mappedServices);
          onChange?.(mappedServices.map(service => servicePayload(service)));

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

  const templateFree = isTemplateFreeServiceCategory(businessCategoryId);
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

  const refreshCategories = async () => {
    try {
      const { loadServiceCategories } = await import('@/app/actions/services');
      const result = await loadServiceCategories();
      if (result.success) {
        setCategories(result.categories);
      }
    } catch {
      setError('Could not load categories');
    }
  };

  const changeCategory = async (operation: 'create' | 'rename' | 'delete', name: string, newName?: string) => {
    const { saveServiceCategory } = await import('@/app/actions/services');
    const result = await saveServiceCategory(operation, name, newName);
    if (!result.success) {
      throw new Error(result.error);
    }
    setCategories(result.categories);
    if (categoryEditor?.location === 'service') {
      setForm(current => ({ ...current, category: result.category }));
      setCategoryChanged(true);
    }
    if (operation !== 'create') {
      const previousKey = categoryKey(name);
      setServices(current => current.map(service => service.category && categoryKey(service.category) === previousKey
        ? { ...service, category: result.category }
        : service));
      setCategoryFilter(current => current === `category:${previousKey}`
        ? result.category ? `category:${categoryKey(result.category)}` : 'all'
        : current);
    }
    setCategoryEditor(null);
  };

  const openForm = () => {
    setError(null);
    setCategoryChanged(false);
    setCategoryEditor(null);
    void refreshCategories();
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
    setError(null);
    setCategoryChanged(false);
    setCategoryEditor(null);
    void refreshCategories();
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
      ? services.map((s, i) => i === editingIndex ? servicePayload(form, categoryChanged) : servicePayload(s))
      : [...services.map(s => servicePayload(s)), servicePayload(form, true)];

    setIsLoading(true);
    setError(null);
    try {
      // Persist immediately when user clicks Add/Update in the modal
      const mod = await import('@/app/actions/services');
      const res = await mod.saveServices(updated);
      if (!(res as any)?.success) {
        throw new Error((res as any)?.error || 'Failed to save services');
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
            category: s.category ?? null,
        }));
        setServices(mappedServices);
        onChange?.(mappedServices.map(service => servicePayload(service)));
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
      const updated = services.filter((_, i) => i !== index).map(s => servicePayload(s));
      setIsLoading(true);
      setError(null);
      try {
        const mod = await import('@/app/actions/services');
        const res = await mod.saveServices(updated);
        if (!(res as any)?.success) {
          throw new Error((res as any)?.error || 'Failed to save services');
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
            category: s.category ?? null,
          }));
          setServices(mappedServices);
          onChange?.(mappedServices.map(service => servicePayload(service)));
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
        await onSubmit(services.map(s => servicePayload(s)));
      } else {
        const mod = await import('@/app/actions/services');
        const result = await mod.saveServices(services.map(s => servicePayload(s)));
        if (!result.success) throw new Error(result.error);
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
      {!templateFree && servicesMissingCanonical.length > 0 && (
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

      {mode === 'settings' && (
        <div className="mb-4 space-y-3">
          <div className="flex items-center gap-2">
            <label htmlFor={categoryFilterId} className="text-sm">Filter by category</label>
            <select id={categoryFilterId} value={categoryFilter} onChange={event => setCategoryFilter(event.target.value)} className={categoryInputClass}>
              <option value="all">All</option>
              <option value="uncategorized">{uncategorized}</option>
              {categories.map(category => <option key={category} value={`category:${categoryKey(category)}`}>{category}</option>)}
            </select>
          </div>
          <details>
            <summary className="cursor-pointer text-sm font-medium" onClick={() => void refreshCategories()}>Manage categories</summary>
            <button type="button" onClick={() => setCategoryEditor({ location: 'settings' })} className="my-2 rounded border px-3 py-1 text-sm">Add category</button>
            <ul className="space-y-1">
              {categories.map(category => (
                <li key={category} className="flex flex-wrap items-center gap-2 text-sm">
                  <span>{category}</span>
                  <button type="button" aria-label={`Rename ${category}`} onClick={() => setCategoryEditor({ location: 'settings', name: category })} className="rounded px-2 py-1 text-blue-600">Rename</button>
                  <button
                    type="button"
                    aria-label={`Delete ${category}`}
                    onClick={() => {
                      if (window.confirm(`Delete “${category}”? Its services will become Uncategorized.`)) {
                        void changeCategory('delete', category).catch(failure => setError(failure.message));
                      }
                    }}
                    className="rounded px-2 py-1 text-red-600"
                  >
                    Delete
                  </button>
                </li>
              ))}
            </ul>
            {categoryEditor?.location === 'settings' && (
              <CategoryNameForm
                key={categoryEditor.name ?? ''}
                name={categoryEditor.name}
                onSave={name => categoryEditor.name ? changeCategory('rename', categoryEditor.name, name) : changeCategory('create', name)}
                onCancel={() => setCategoryEditor(null)}
              />
            )}
          </details>
        </div>
      )}

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-muted">
            <tr className="border-b border-border">
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Service</th>
              {!templateFree && <th className="px-3 py-2 text-left font-medium text-muted-foreground">Type</th>}
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Category</th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Price</th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Duration (mins)</th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Payment</th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Details</th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {services.map((s, i) => {
              const serviceCategory = s.category ? `category:${categoryKey(s.category)}` : 'uncategorized';
              if (categoryFilter !== 'all' && categoryFilter !== serviceCategory) {
                return null;
              }
              const rowKey = s.id ? `id-${s.id}` : `idx-${i}`;
              const sPrice = Number.parseFloat(s.price || '0');
              const sReserve = Number.parseFloat(s.reservationFee || '0');
              const sBalance = sPrice - sReserve;
              return (
                <tr key={rowKey}>
                  <td className="px-3 py-2 text-card-foreground">{s.name || 'Service name'}</td>
                  {!templateFree && (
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
                  )}
                  <td className="px-3 py-2 text-card-foreground">{s.category || uncategorized}</td>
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
                <label className="mb-1 block text-sm font-medium" htmlFor={categoryId}>Category</label>
                <div className="flex gap-2">
                  <select
                    id={categoryId}
                    required
                    value={form.category ? `category:${categoryKey(form.category)}` : 'uncategorized'}
                    onChange={(event) => {
                      const label = categories.find(category => `category:${categoryKey(category)}` === event.target.value);
                      setForm(current => ({ ...current, category: label ?? null }));
                      setCategoryChanged(true);
                    }}
                    className={`${categoryInputClass} min-w-0 flex-1`}
                  >
                    <option value="uncategorized">{uncategorized}</option>
                    {categories.map(category => <option key={category} value={`category:${categoryKey(category)}`}>{category}</option>)}
                    {form.category && !categories.some(category => categoryKey(category) === categoryKey(form.category!)) && (
                      <option value={`category:${categoryKey(form.category)}`}>{form.category}</option>
                    )}
                  </select>
                  <button type="button" aria-label="Add service category" className="rounded border px-3 text-sm" onClick={() => setCategoryEditor({ location: 'service' })}>
                    + Add
                  </button>
                </div>
                {categoryEditor?.location === 'service' && (
                  <CategoryNameForm onSave={name => changeCategory('create', name)} onCancel={() => setCategoryEditor(null)} />
                )}
              </div>

              {!templateFree && (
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

              )}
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

            {error && <p role="alert" className="mt-3 text-sm text-red-600">{error}</p>}
            <div className="mt-6 flex gap-3">
              <button type="button" onClick={saveService} disabled={isLoading || categoryEditor?.location === 'service'} className="flex-1 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50">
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

      {error && !showForm && <div role="alert" className="mt-3 text-sm text-red-600">{error}</div>}
      {success && <div className="mt-3 text-sm text-green-600">{success}</div>}
    </div>
  );
}
