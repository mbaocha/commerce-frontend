'use client';

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';

import { operatorDialog } from '@/components/ui/operatorDialog';
import { formatPrice, getCurrencyFromCountry, getCurrencySymbol } from '@/utils/currency';
import { categoryKey } from '@/utils/serviceCategory';

import { ServiceVideos } from './KnowledgeMedia';
import ServiceImageEditor from './ServiceImageEditor';

type Mode = 'onboarding' | 'settings';

export type Service = {
  id?: number;
  name: string;
  price: string;
  duration: string;
  details: string;
  reservationFee: string;
  category?: string | null;
  completionOperation?: unknown;
  supportsAppointments?: boolean;
  isActive?: boolean;
  updatedAt?: string;
};

type ServicesFormProps = {
  initialServices?: Service[];
  mode?: Mode;
  onChange?: (services: Service[]) => void;
  onSubmit?: (services: Service[]) => Promise<void> | void;
  onEditingChange?: (editing: boolean) => void;
  country?: string; // Country from parent component (e.g., dashboard formData.country)
};

const uncategorized = 'Uncategorized';
const categoryInputClass = 'rounded-md border border-input bg-background px-3 py-2 text-sm';

function servicePayload(service: Service, includeCategory = false) {
  const { category, id, name, price, duration, details, reservationFee } = service;
  const fields = { ...(id === undefined ? {} : { id }), name, price, duration, details, reservationFee };
  return includeCategory ? { ...fields, category: category ?? null } : fields;
}

type ServiceRow = {
  id: number;
  name: string;
  price: unknown;
  durationMinutes: unknown;
  details: string;
  reservationFee: unknown;
  category: string | null;
} & Pick<Service, 'completionOperation' | 'supportsAppointments' | 'isActive' | 'updatedAt'>;

function displayServices(rows: ServiceRow[]): Service[] {
  return rows.filter(row => row.isActive !== false).map(row => ({
    ...row,
    price: String(row.price ?? ''),
    duration: String(row.durationMinutes ?? ''),
    reservationFee: String(row.reservationFee ?? ''),
  }));
}

type Operation = 'appointment' | 'information';
function savedOperation(service?: Service): Operation | null {
  if (service?.completionOperation === 'information') {
    return 'information';
  }
  return service?.supportsAppointments === false ? null : 'appointment';
}

type SchedulingDraft = {
  form: Service;
  operation: Operation;
  originalOperation: Operation | null;
  creationKey: string | null;
  categoryChanged: boolean;
  pendingPublication: boolean;
};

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
  const { initialServices, mode = 'settings', onChange, onSubmit, onEditingChange, country: countryProp } = props;

  const [services, setServices] = useState<Service[]>(initialServices || []);
  const [categories, setCategories] = useState<string[]>([]);
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [categoryChanged, setCategoryChanged] = useState(false);
  const [categoryEditor, setCategoryEditor] = useState<{ location: 'service' | 'settings'; name?: string } | null>(null);
  const categoryId = useId();
  const categoryFilterId = useId();
  useEffect(() => {
    if (initialServices) {
      onChange?.(initialServices);
    } else {
      onChange?.([]);
    }
  }, [initialServices, onChange]);
  const [isLoading, setIsLoading] = useState(true);
  const [catalogueVerified, setCatalogueVerified] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [refreshServiceId, setRefreshServiceId] = useState<number | null>(null);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [scope, setScope] = useState<{ organizationId: number; actorId: string; key: string } | null>(null);
  const [operation, setOperation] = useState<Operation>('appointment');
  const [originalOperation, setOriginalOperation] = useState<Operation | null>('appointment');
  const [creationKey, setCreationKey] = useState<string | null>(null);
  const [pendingPublication, setPendingPublication] = useState(false);
  const publishing = pendingPublication || operation !== originalOperation;
  useEffect(() => {
    onEditingChange?.(showForm || isLoading || !catalogueVerified);
  }, [showForm, isLoading, catalogueVerified, onEditingChange]);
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
  });

  const retainDraft = useCallback((pending: boolean) => {
    if (!scope) {
      return;
    }
    try {
      if (pending || publishing) {
        const draft: SchedulingDraft = {
          form,
          operation,
          originalOperation,
          creationKey,
          categoryChanged,
          pendingPublication: pending,
        };
        sessionStorage.setItem(scope.key, JSON.stringify(draft));
      } else {
        sessionStorage.removeItem(scope.key);
      }
    } catch {
      // Keep the open draft usable if browser storage is unavailable.
    }
  }, [scope, publishing, form, operation, originalOperation, creationKey, categoryChanged]);

  useEffect(() => {
    if (showForm) {
      retainDraft(pendingPublication);
    }
  }, [showForm, pendingPublication, retainDraft]);

  const closeForm = () => {
    try {
      if (scope) {
        sessionStorage.removeItem(scope.key);
      }
    } catch {
      // Closing the form must not depend on browser storage.
    }
    setPendingPublication(false);
    setShowForm(false);
    setEditingIndex(null);
  };

  // Update country when prop changes
  useEffect(() => {
    if (countryProp) {
      setUserCountry(countryProp);
    }
  }, [countryProp]);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setCatalogueVerified(false);
      setIsLoading(true);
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
        if (!cancelled && (!servicesRes.success || !servicesRes.organizationId || !servicesRes.actorId)) {
          throw new Error('The service catalogue could not be verified. Select an organization and reload.');
        }
        if (!cancelled && servicesRes.success) {
          setCatalogueVerified(true);
          const mappedServices = displayServices(servicesRes.data ?? []);
          setServices(mappedServices);
          onChange?.(mappedServices);
          if (servicesRes.organizationId && servicesRes.actorId) {
            const key = `service-scheduling:${servicesRes.actorId}:${servicesRes.organizationId}`;
            setScope({ organizationId: servicesRes.organizationId, actorId: servicesRes.actorId, key });
            try {
              const stored = sessionStorage.getItem(key);
              if (stored) {
                const draft = JSON.parse(stored) as SchedulingDraft;
                if (draft.form.id) {
                  const index = mappedServices.findIndex(service => service.id === draft.form.id);
                  if (index === -1) {
                    sessionStorage.removeItem(key);
                    return;
                  }
                  setEditingIndex(index);
                }
                setForm(draft.form);
                setOperation(draft.operation);
                const live = mappedServices.find(service => service.id === draft.form.id);
                setOriginalOperation(draft.pendingPublication || !live ? draft.originalOperation : savedOperation(live));
                setPendingPublication(Boolean(draft.pendingPublication));
                setCreationKey(draft.creationKey);
                setCategoryChanged(draft.categoryChanged);
                setShowForm(true);
              }
            } catch {
              // A stale or inaccessible browser draft must not block catalogue loading.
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
  }, [initialServices, mode, countryProp, onChange, loadAttempt]);

  const title = useMemo(() => (
    mode === 'onboarding' ? 'Step 2: Add Your Services' : 'Services'
  ), [mode]);

  const subtitle = useMemo(() => (
    mode === 'onboarding' ? 'Add the services your business offers.' : undefined
  ), [mode]);

  const setField = (field: keyof Service, value: string) => {
    setForm(prev => ({ ...prev, [field]: value }));
  };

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

  const refreshSavedService = async (serviceId?: number) => {
    setError(null);
    try {
      const { loadServices } = await import('@/app/actions/services');
      const result = await loadServices();
      if (!result.success || !Array.isArray(result.data)
        || (scope && (result.organizationId !== scope.organizationId || result.actorId !== scope.actorId))) {
        throw new Error('Refresh failed');
      }
      const mapped = displayServices(result.data);
      const index = serviceId == null ? -1 : mapped.findIndex(row => row.id === serviceId);
      if (serviceId != null && index === -1) {
        throw new Error('Saved service unavailable');
      }
      setServices(mapped);
      setCatalogueVerified(true);
      onChange?.(mapped);
      if (index >= 0) {
        setEditingIndex(index);
      }
      setRefreshServiceId(null);
      return true;
    } catch {
      setCatalogueVerified(false);
      setError('The service list could not be verified. Refresh before making further catalogue changes.');
      return false;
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
    if (operation !== 'create' && !await refreshSavedService()) {
      throw new Error('The category was saved. Refresh the service list before making further changes.');
    }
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
    });
    setEditingIndex(null);
    setOperation('appointment');
    setOriginalOperation('appointment');
    setCreationKey(globalThis.crypto.randomUUID());
    setShowForm(true);
  };

  const editService = (index: number) => {
    setError(null);
    setCategoryChanged(false);
    setCategoryEditor(null);
    void refreshCategories();
    setEditingIndex(index);
    const service = services[index];
    const mode = savedOperation(service);
    setOriginalOperation(mode);
    setOperation(mode ?? 'appointment');
    setCreationKey(null);
    setForm(service ?? {
      name: '',
      price: '',
      duration: '',
      details: '',
      reservationFee: '',
    });
    setShowForm(true);
  };

  const catalogueVersion = () => {
    if (!catalogueVerified || !scope) {
      throw new Error('Refresh the service list before making changes.');
    }
    const activeServices = services.map((service) => {
      if (!service.id || !service.updatedAt) {
        throw new Error('The service list is incomplete. Refresh it before making changes.');
      }
      return { id: service.id, updatedAt: service.updatedAt };
    });
    return { organizationId: scope.organizationId, activeServices };
  };

  const saveService = async () => {
    if (!catalogueVerified && !pendingPublication) {
      return;
    }
    const updated = editingIndex !== null
      ? services.map((s, i) => i === editingIndex ? servicePayload(form, categoryChanged) : servicePayload(s))
      : [...services.map(s => servicePayload(s)), servicePayload(form, true)];

    setIsLoading(true);
    setError(null);
    try {
      let newServiceId: number | undefined;
      if (publishing) {
        if (!scope) {
          throw new Error('Select an organization you own before changing service scheduling.');
        }
        const { readBookingRequirements, saveServiceScheduling } = await import('@/app/actions/booking-requirements');
        const current = await readBookingRequirements();
        if (!current.ok) {
          throw new Error(current.message);
        }
        if (current.data.organization_id !== scope.organizationId) {
          throw new Error('The active organization changed. Select the original organization before retrying.');
        }
        const { id, ...fields } = servicePayload(form, categoryChanged || !form.id);
        retainDraft(true);
        setPendingPublication(true);
        const result = await saveServiceScheduling({
          ...fields,
          organizationId: scope.organizationId,
          operation,
          ...(id
            ? { kind: 'edit', serviceId: id, updatedAt: form.updatedAt }
            : { kind: 'create', creationKey }),
        }, current.data.revision);
        if (!result.ok) {
          if (!pendingPublication && result.code !== 'unavailable') {
            retainDraft(false);
            setPendingPublication(false);
          }
          throw new Error(result.message);
        }
        newServiceId = result.data.serviceId;
      } else {
        const catalogue = await import('@/app/actions/services');
        const result = await catalogue.saveServices(updated, catalogueVersion());
        if (!result.success) {
          throw new Error(result.error || 'Failed to save services');
        }
        if (editingIndex === null && result.createdServiceIds?.length === 1) {
          newServiceId = result.createdServiceIds[0];
        }
      }
      if (newServiceId && !publishing) {
        const saved = { ...form, id: newServiceId };
        setForm(saved);
        setEditingIndex(services.length);
        setServices([...services, saved]);
      }

      const savedId = newServiceId ?? form.id;
      if (savedId) {
        setRefreshServiceId(savedId);
      }
      if (!await refreshSavedService(savedId)) {
        return;
      }

      setSuccess(editingIndex !== null ? 'Service updated' : 'Service added');
      // Reset form and close modal
      setForm({
        name: '',
        price: '',
        duration: '',
        details: '',
        reservationFee: '',
      });
      closeForm();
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
        const res = await mod.saveServices(updated, catalogueVersion());
        if (!(res as any)?.success) {
          throw new Error((res as any)?.error || 'Failed to save services');
        }

        if (!await refreshSavedService()) {
          return;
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
      if (onSubmit) {
        await onSubmit(services.map(s => servicePayload(s)));
      } else {
        const mod = await import('@/app/actions/services');
        const result = await mod.saveServices(services.map(s => servicePayload(s)), catalogueVersion());
        if (!result.success) {
          throw new Error(result.error);
        }
      }
      if (await refreshSavedService()) {
        setSuccess('Services saved successfully');
      }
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
          <details onToggle={(event) => {
            if (event.currentTarget.open) {
              void refreshCategories();
            }
          }}
          >
            <summary className="cursor-pointer text-sm font-medium">Manage categories</summary>
            <button type="button" onClick={() => setCategoryEditor({ location: 'settings' })} className="my-2 rounded border px-3 py-1 text-sm">Add category</button>
            <ul className="space-y-1">
              {categories.map(category => (
                <li key={category} className="flex flex-wrap items-center gap-2 text-sm">
                  <span>{category}</span>
                  <button type="button" aria-label={`Rename ${category}`} onClick={() => setCategoryEditor({ location: 'settings', name: category })} className="rounded px-2 py-1 text-blue-600">Rename</button>
                  <button
                    type="button"
                    aria-label={`Delete ${category}`}
                    onClick={async () => {
                      if (await operatorDialog(`Delete “${category}”? Its services will become Uncategorized.`, 'Delete')) {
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
                  <td className="px-3 py-2 text-card-foreground">{s.category || uncategorized}</td>
                  <td className="px-3 py-2 text-card-foreground">{s.price ? formatPrice(Number.parseFloat(s.price) * 100, userCurrency) : 'Price'}</td>
                  <td className="px-3 py-2 text-card-foreground">{s.supportsAppointments === false ? '—' : s.duration ? `${s.duration} mins` : 'Duration'}</td>
                  <td className="px-3 py-2 text-card-foreground">
                    {s.supportsAppointments === false
                      ? '—'
                      : (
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
                        )}
                  </td>
                  <td className="px-3 py-2 text-card-foreground">{s.details || 'Details'}</td>
                  <td className="px-3 py-2">
                    <div className="flex gap-2">
                      <button type="button" onClick={() => editService(i)} disabled={showForm || isLoading || !catalogueVerified} className="rounded px-2 py-1 text-sm text-blue-600 hover:bg-blue-50 hover:text-blue-800">Edit</button>
                      <button type="button" onClick={() => deleteService(i)} disabled={showForm || isLoading || !catalogueVerified} className="rounded px-2 py-1 text-sm text-red-600 hover:bg-red-50 hover:text-red-800">Delete</button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="mt-6 flex gap-3">
        <button type="button" onClick={openForm} disabled={showForm || isLoading || !catalogueVerified} className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground ring-offset-background transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50">
          Add Service
        </button>
      </div>

      {showForm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
          <div className="mx-4 max-h-[90vh] w-full max-w-md overflow-y-auto rounded-lg border border-border bg-background p-6">
            <h3 className="mb-4 text-lg font-semibold">{editingIndex !== null ? 'Edit Service' : 'Add New Service'}</h3>

            <fieldset disabled={pendingPublication || isLoading} className="contents">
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

                <div>
                  <label className="mb-1 block text-sm font-medium" htmlFor="service-price">Price</label>
                  <input id="service-price" type="number" value={form.price} onChange={event => setField('price', event.target.value)} className="w-full rounded-md border border-input bg-background px-3 py-2" placeholder="Enter price" />
                </div>

                <div>
                  <label className="mb-1 block text-sm font-medium" htmlFor="service-operation">Service type</label>
                  <select id="service-operation" value={operation} onChange={event => setOperation(event.target.value as Operation)} className={categoryInputClass}>
                    <option value="appointment">Scheduled appointment</option>
                    <option value="information">Non-scheduled information</option>
                  </select>
                  {publishing && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      Scheduling changes must be published by the owner of the active organization.
                      {' '}
                      <a className="underline" href="/onboarding/organization-selection">Select an organization</a>
                    </p>
                  )}
                </div>

                {operation === 'appointment' && (
                  <div>
                    <label className="mb-1 block text-sm font-medium" htmlFor="service-duration">Duration (minutes)</label>
                    <input id="service-duration" type="number" value={form.duration} onChange={event => setField('duration', event.target.value)} className="w-full rounded-md border border-input bg-background px-3 py-2" placeholder="Enter duration" />
                  </div>
                )}

                <div>
                  <label className="mb-1 block text-sm font-medium" htmlFor="service-details">Details</label>
                  <textarea id="service-details" value={form.details} onChange={event => setField('details', event.target.value)} className="w-full rounded-md border border-input bg-background px-3 py-2" placeholder="Enter details" rows={3} />
                </div>
                {form.id && <ServiceImageEditor key={form.id} serviceId={form.id} />}
                {form.id && <ServiceVideos key={`videos-${form.id}`} serviceId={form.id} />}
              </div>

              {operation === 'appointment' && (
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
              )}
            </fieldset>

            {error && <p role="alert" className="mt-3 text-sm text-red-600">{error}</p>}
            {pendingPublication && refreshServiceId === null && (
              <p className="mt-3 text-sm">Retry the pending change or refresh the catalogue before discarding this draft.</p>
            )}
            {(refreshServiceId !== null || pendingPublication || !catalogueVerified) && (
              <button
                type="button"
                disabled={isLoading}
                className="rounded-md border border-border px-3 py-2 text-sm"
                onClick={async () => {
                  setIsLoading(true);
                  try {
                    if (await refreshSavedService(refreshServiceId ?? undefined)) {
                      closeForm();
                    }
                  } finally {
                    setIsLoading(false);
                  }
                }}
              >
                {refreshServiceId === null && pendingPublication ? 'Refresh and discard draft' : 'Refresh service list'}
              </button>
            )}
            <div className="mt-6 flex gap-3">
              <button type="button" onClick={() => void saveService()} disabled={isLoading || (!catalogueVerified && !pendingPublication) || refreshServiceId !== null || categoryEditor?.location === 'service'} className="flex-1 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50">
                {isLoading ? 'Saving...' : pendingPublication ? 'Retry scheduling change' : (editingIndex !== null ? 'Update Service' : 'Add Service')}
              </button>
              <button type="button" onClick={closeForm} disabled={isLoading || refreshServiceId !== null || pendingPublication} className="flex-1 rounded-md bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground hover:bg-secondary/80 disabled:cursor-not-allowed disabled:opacity-50">
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      <div className={`mt-6 ${mode === 'onboarding' ? '' : 'flex gap-3'}`}>
        {mode === 'settings' && (
          <button type="button" onClick={save} disabled={isLoading || showForm || !catalogueVerified} className="rounded-md bg-secondary px-4 py-2 text-sm text-secondary-foreground hover:bg-secondary/80 disabled:opacity-50">
            {isLoading ? 'Saving…' : 'Save Services'}
          </button>
        )}
      </div>

      {error && !showForm && <div role="alert" className="mt-3 text-sm text-red-600">{error}</div>}
      {!catalogueVerified && !isLoading && !showForm && (
        <button type="button" onClick={() => setLoadAttempt(previous => previous + 1)}>Refresh service list</button>
      )}
      {success && <div className="mt-3 text-sm text-green-600">{success}</div>}
    </div>
  );
}
