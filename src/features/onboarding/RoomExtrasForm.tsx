'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';

import { loadRoomExtras, loadRoomTypesForExtras, saveRoomExtras } from '@/app/actions/room-extras';
import { formatPrice, getCurrencyFromCountry, getCurrencySymbol } from '@/utils/currency';

type Mode = 'onboarding' | 'settings';

type ChargeType = 'per_night' | 'per_person' | 'one_time';

interface RoomTypeOption {
  id?: number;
  name: string;
  is_active?: boolean;
}

export interface RoomExtra {
  id?: number;
  name: string;
  description?: string;
  price: number;
  charge_type: ChargeType;
  applies_to_all: boolean;
  applicable_rooms: number[];
  is_active: boolean;
  meta?: Record<string, unknown>;
}

interface RoomExtrasFormProps {
  initialExtras?: RoomExtra[];
  availableRooms?: RoomTypeOption[];
  mode?: Mode;
  country?: string;
  onChange?: (extras: RoomExtra[]) => void;
}

const defaultExtra: RoomExtra = {
  name: '',
  description: '',
  price: 0,
  charge_type: 'per_night',
  applies_to_all: true,
  applicable_rooms: [],
  is_active: true,
  meta: {},
};

const cloneExtrasList = (list?: RoomExtra[]): RoomExtra[] =>
  (list || []).map((extra) => ({
    ...defaultExtra,
    ...extra,
    applicable_rooms: Array.isArray(extra.applicable_rooms)
      ? [...extra.applicable_rooms]
      : [],
    meta: extra.meta ? { ...extra.meta } : {},
  }));

const normaliseDescription = (value?: string) => (value ?? '').trim();

const areNumberArraysEqual = (a?: number[], b?: number[]) => {
  const left = Array.isArray(a) ? a : [];
  const right = Array.isArray(b) ? b : [];
  if (left.length !== right.length) return false;
  return left.every((value, index) => value === right[index]);
};

const areMetaEqual = (
  a?: Record<string, unknown>,
  b?: Record<string, unknown>,
) => {
  const left = a && typeof a === 'object' ? a : {};
  const right = b && typeof b === 'object' ? b : {};
  return JSON.stringify(left) === JSON.stringify(right);
};

const areExtrasEqual = (a: RoomExtra[], b: RoomExtra[]) => {
  if (a.length !== b.length) return false;
  return a.every((extra, index) => {
    const other = b[index];
    if (!other) return false;
    return (
      extra.id === other.id &&
      extra.name === other.name &&
      normaliseDescription(extra.description) === normaliseDescription(other.description) &&
      Number(extra.price ?? 0) === Number(other.price ?? 0) &&
      extra.charge_type === other.charge_type &&
      Boolean(extra.applies_to_all) === Boolean(other.applies_to_all) &&
      Boolean(extra.is_active) === Boolean(other.is_active) &&
      areNumberArraysEqual(extra.applicable_rooms, other.applicable_rooms) &&
      areMetaEqual(extra.meta, other.meta)
    );
  });
};

export default function RoomExtrasForm(props: RoomExtrasFormProps) {
  const {
    initialExtras,
    availableRooms,
    mode = 'settings',
    country,
    onChange,
  } = props;

  const [extras, setExtras] = useState<RoomExtra[]>(() => cloneExtrasList(initialExtras));
  const [rooms, setRooms] = useState<RoomTypeOption[]>(availableRooms || []);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [form, setForm] = useState<RoomExtra>({ ...defaultExtra });
  const [formErrors, setFormErrors] = useState<Record<string, string>>({});

  const resolvedCountry = country || 'GB';
  const currencyCode = useMemo(() => getCurrencyFromCountry(resolvedCountry), [resolvedCountry]);
  const currencySymbol = useMemo(() => getCurrencySymbol(currencyCode), [currencyCode]);

  const onChangeRef = useRef(onChange);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    const incoming = cloneExtrasList(initialExtras);
    setExtras((current) => (areExtrasEqual(current, incoming) ? current : incoming));
  }, [initialExtras]);

  useEffect(() => {
    onChangeRef.current?.(extras);
  }, [extras]);

  useEffect(() => {
    if (availableRooms) {
      setRooms(availableRooms);
    }
  }, [availableRooms]);

  useEffect(() => {
    let cancelled = false;

    async function loadData() {
      if (initialExtras) return;
      try {
        const res = await loadRoomExtras();
        if (!cancelled && res?.success) {
          const mapped = (res.data || []).map((extra: any) => ({
            id: extra.id,
            name: extra.name ?? '',
            description: extra.description ?? '',
            price: parseFloat(extra.price ?? '0') || 0,
            charge_type: (extra.chargeType ?? 'per_night') as ChargeType,
            applies_to_all: Boolean(extra.appliesToAll),
            applicable_rooms: Array.isArray(extra.applicableRooms)
              ? extra.applicableRooms.map((value: any) => Number(value)).filter((value: number) => Number.isFinite(value))
              : [],
            is_active: extra.isActive !== false,
            meta: typeof extra.meta === 'object' && extra.meta !== null ? extra.meta : {},
          }));
          setExtras(cloneExtrasList(mapped));
        }
      } catch (err) {
        console.error('Failed to load room extras:', err);
      }
    }

    void loadData();
    return () => {
      cancelled = true;
    };
  }, [initialExtras]);

  useEffect(() => {
    let cancelled = false;

    async function loadRoomOptions() {
      if (availableRooms) return;
      try {
        const res = await loadRoomTypesForExtras();
        if (!cancelled && res?.success) {
          setRooms(res.data || []);
        }
      } catch (err) {
        console.error('Failed to load room types for extras:', err);
      }
    }

    void loadRoomOptions();
    return () => {
      cancelled = true;
    };
  }, [availableRooms]);

  const roomsWithIds = useMemo(
    () => rooms.filter((room) => Number.isFinite(room.id)),
    [rooms]
  );

  const unsavedRooms = useMemo(
    () => rooms.filter((room) => !room.id),
    [rooms]
  );

  const title = useMemo(
    () => (mode === 'onboarding' ? 'Step 2: Configure Room Extras' : 'Room Extras'),
    [mode]
  );

  const subtitle = useMemo(
    () => 'Define optional add-ons like breakfast, parking, or late checkout that guests can include with their reservation.',
    []
  );

  const resetForm = () => {
    setForm({ ...defaultExtra });
    setFormErrors({});
    setEditingIndex(null);
  };

  const handleOpenForm = () => {
    resetForm();
    setShowForm(true);
  };

  const handleEdit = (index: number) => {
    const extra = extras[index];
    if (!extra) return;
    setEditingIndex(index);
    setForm({
      ...defaultExtra,
      ...extra,
      price: Number(extra.price || 0),
      applicable_rooms: Array.isArray(extra.applicable_rooms) ? extra.applicable_rooms : [],
    });
    setFormErrors({});
    setShowForm(true);
  };

  const validate = () => {
    const nextErrors: Record<string, string> = {};
    if (!form.name.trim()) {
      nextErrors.name = 'Name is required';
    }
    if (Number.isNaN(Number(form.price)) || Number(form.price) < 0) {
      nextErrors.price = 'Enter a valid price';
    }
    if (!form.charge_type) {
      nextErrors.charge_type = 'Select a charge type';
    }
    if (!form.applies_to_all && (!form.applicable_rooms || form.applicable_rooms.length === 0)) {
      nextErrors.applicable_rooms = 'Select at least one room type';
    }
    setFormErrors(nextErrors);
    return Object.keys(nextErrors).length === 0;
  };

  const persistExtras = async (payload: RoomExtra[]) => {
    try {
      const formatted = payload.map((extra) => ({
        id: extra.id,
        name: extra.name,
        description: extra.description,
        price: Number(extra.price ?? 0),
        charge_type: extra.charge_type,
        applies_to_all: extra.applies_to_all,
        applicable_rooms: extra.applies_to_all ? [] : extra.applicable_rooms,
        is_active: extra.is_active,
        meta: extra.meta || {},
      }));

      const result = await saveRoomExtras(formatted);
      if (!result?.success) {
        throw new Error(result?.error || 'Failed to save room extras');
      }
      setSuccess('Room extras saved');
      setTimeout(() => setSuccess(null), 2000);
    } catch (err: any) {
      console.error('Failed to persist room extras:', err);
      setError(err?.message || 'Failed to save room extras');
      setTimeout(() => setError(null), 4000);
    }
  };

  const handleSave = async () => {
    if (!validate()) return;
    setIsLoading(true);
    try {
      const payload: RoomExtra = {
        id: editingIndex !== null ? extras[editingIndex!]?.id : undefined,
        name: form.name.trim(),
        description: form.description?.trim() || undefined,
        price: Number(form.price || 0),
        charge_type: form.charge_type,
        applies_to_all: Boolean(form.applies_to_all),
        applicable_rooms: form.applies_to_all
          ? []
          : (form.applicable_rooms || []).filter((value) => roomsWithIds.some((room) => room.id === value)),
        is_active: Boolean(form.is_active),
        meta: form.meta || {},
      };

      const updated = editingIndex !== null
        ? extras.map((extra, index) => (index === editingIndex ? payload : extra))
        : [...extras, payload];

      setExtras(updated);
      await persistExtras(updated);

      resetForm();
      setShowForm(false);
    } finally {
      setIsLoading(false);
    }
  };

  const handleDelete = async (index: number) => {
    const updated = extras.filter((_, i) => i !== index);
    setExtras(updated);
    await persistExtras(updated);
  };

  const toggleApplicableRoom = (roomId: number) => {
    setForm((prev) => {
      const exists = prev.applicable_rooms.includes(roomId);
      return {
        ...prev,
        applicable_rooms: exists
          ? prev.applicable_rooms.filter((id) => id !== roomId)
          : [...prev.applicable_rooms, roomId],
      };
    });
  };

  const priceInMinorUnits = (price: number) => Math.round(Number(price || 0) * 100);

  return (
    <div className="bg-card border border-border rounded-lg p-6">
      {mode === 'onboarding' && (
        <header className="mb-6">
          <h1 className="text-xl font-semibold text-foreground">{title}</h1>
          <p className="text-muted-foreground mt-1">{subtitle}</p>
        </header>
      )}
      {mode === 'settings' && (
        <h3 className="text-lg font-semibold text-foreground mb-4">{title}</h3>
      )}

      {error && (
        <div className="mb-4 rounded-md bg-red-50 border border-red-200 text-red-700 px-3 py-2 text-sm">
          {error}
        </div>
      )}
      {success && (
        <div className="mb-4 rounded-md bg-green-50 border border-green-200 text-green-700 px-3 py-2 text-sm">
          {success}
        </div>
      )}

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-muted">
            <tr className="border-b border-border">
              <th className="text-left font-medium px-3 py-2 text-muted-foreground">Extra</th>
              <th className="text-left font-medium px-3 py-2 text-muted-foreground">Price</th>
              <th className="text-left font-medium px-3 py-2 text-muted-foreground">Charge Type</th>
              <th className="text-left font-medium px-3 py-2 text-muted-foreground">Applies To</th>
              <th className="text-left font-medium px-3 py-2 text-muted-foreground">Status</th>
              <th className="text-left font-medium px-3 py-2 text-muted-foreground">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {extras.map((extra, index) => {
              const appliesLabel = extra.applies_to_all
                ? 'All room types'
                : extra.applicable_rooms
                    .map((roomId) => rooms.find((room) => room.id === roomId)?.name || `Room #${roomId}`)
                    .join(', ') || 'Specific rooms';
              return (
                <tr key={`${extra.name}-${index}`}>
                  <td className="px-3 py-2 text-card-foreground">
                    <div className="font-medium text-card-foreground">{extra.name || 'Extra name'}</div>
                    {extra.description && (
                      <div className="text-xs text-muted-foreground mt-1 max-w-sm">{extra.description}</div>
                    )}
                  </td>
                  <td className="px-3 py-2 text-card-foreground">
                    {formatPrice(priceInMinorUnits(extra.price), currencyCode)}
                  </td>
                  <td className="px-3 py-2 text-card-foreground">
                    {extra.charge_type.replace(/_/g, ' ')}
                  </td>
                  <td className="px-3 py-2 text-card-foreground">
                    {appliesLabel || 'All room types'}
                  </td>
                  <td className="px-3 py-2 text-card-foreground">{extra.is_active ? 'Active' : 'Inactive'}</td>
                  <td className="px-3 py-2">
                    <div className="flex gap-2">
                      <button onClick={() => handleEdit(index)} className="text-blue-600 hover:text-blue-800 text-sm px-2 py-1 rounded hover:bg-blue-50">Edit</button>
                      <button onClick={() => handleDelete(index)} className="text-red-600 hover:text-red-800 text-sm px-2 py-1 rounded hover:bg-red-50">Delete</button>
                    </div>
                  </td>
                </tr>
              );
            })}
            {extras.length === 0 && (
              <tr>
                <td colSpan={6} className="px-3 py-6 text-center text-muted-foreground text-sm">
                  No extras configured yet. Add your first extra to offer guests add-ons during booking.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="mt-6">
        <button
          onClick={handleOpenForm}
          className="inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 bg-primary text-primary-foreground hover:bg-primary/90 h-10 px-4 py-2"
        >
          Add Extra
        </button>
      </div>

      {showForm && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-background rounded-lg border border-border p-6 w-full max-w-lg mx-4 max-h-[90vh] overflow-y-auto">
            <h3 className="text-lg font-semibold mb-4">{editingIndex !== null ? 'Edit Extra' : 'Add Extra'}</h3>

            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium mb-1">Name</label>
                <input
                  type="text"
                  value={form.name}
                  onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
                  className="w-full px-3 py-2 border border-input rounded-md bg-background"
                  placeholder="e.g. Continental breakfast"
                />
                {formErrors.name && <p className="text-xs text-red-600 mt-1">{formErrors.name}</p>}
              </div>

              <div>
                <label className="block text-sm font-medium mb-1">Description</label>
                <textarea
                  value={form.description ?? ''}
                  onChange={(e) => setForm((prev) => ({ ...prev, description: e.target.value }))}
                  className="w-full px-3 py-2 border border-input rounded-md bg-background"
                  placeholder="Add any notes customers should know"
                  rows={3}
                />
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium mb-1">Price</label>
                  <div className="flex items-center gap-2">
                    <span className="text-sm text-muted-foreground">{currencySymbol}</span>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={form.price ?? 0}
                      onChange={(e) => setForm((prev) => ({ ...prev, price: Number(e.target.value) }))}
                      className="flex-1 px-3 py-2 border border-input rounded-md bg-background"
                      placeholder="0.00"
                    />
                  </div>
                  {formErrors.price && <p className="text-xs text-red-600 mt-1">{formErrors.price}</p>}
                </div>

                <div>
                  <label className="block text-sm font-medium mb-1">Charge Type</label>
                  <select
                    value={form.charge_type}
                    onChange={(e) => setForm((prev) => ({ ...prev, charge_type: e.target.value as ChargeType }))}
                    className="w-full px-3 py-2 border border-input rounded-md bg-background"
                  >
                    <option value="per_night">Per night</option>
                    <option value="per_person">Per person</option>
                    <option value="one_time">One-time fee</option>
                  </select>
                  {formErrors.charge_type && <p className="text-xs text-red-600 mt-1">{formErrors.charge_type}</p>}
                </div>
              </div>

              <div className="flex items-center justify-between gap-3">
                <div>
                  <label className="text-sm font-medium">Applies to all room types</label>
                  <p className="text-xs text-muted-foreground">Toggle off to limit this extra to specific rooms.</p>
                </div>
                <label className="inline-flex items-center cursor-pointer">
                  <input
                    type="checkbox"
                    className="sr-only"
                    checked={form.applies_to_all}
                    onChange={(e) => setForm((prev) => ({ ...prev, applies_to_all: e.target.checked, applicable_rooms: e.target.checked ? [] : prev.applicable_rooms }))}
                  />
                  <span className={`w-11 h-6 flex items-center rounded-full p-1 transition-colors ${form.applies_to_all ? 'bg-primary' : 'bg-muted'}`}>
                    <span className={`bg-background w-4 h-4 rounded-full shadow transform transition-transform ${form.applies_to_all ? 'translate-x-5' : ''}`} />
                  </span>
                </label>
              </div>

              <div className={`${form.applies_to_all ? 'opacity-50' : ''}`}>
                <label className="block text-sm font-medium mb-2">Applies to room types</label>
                {roomsWithIds.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Save at least one room type to target specific rooms.</p>
                ) : (
                  <div className="space-y-2">
                    {roomsWithIds.map((room) => (
                      <label key={room.id} className="flex items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          disabled={form.applies_to_all}
                          checked={form.applicable_rooms.includes(room.id!)}
                          onChange={() => toggleApplicableRoom(room.id!)}
                          className="h-4 w-4"
                        />
                        <span className="text-card-foreground">{room.name}{room.is_active === false ? ' (inactive)' : ''}</span>
                      </label>
                    ))}
                    {formErrors.applicable_rooms && <p className="text-xs text-red-600 mt-1">{formErrors.applicable_rooms}</p>}
                  </div>
                )}
                {form.applies_to_all && (
                  <p className="text-xs text-muted-foreground mt-1">Extras will apply to every room type when this toggle is on.</p>
                )}
              </div>

              {unsavedRooms.length > 0 && (
                <div className="text-xs text-amber-600 bg-amber-50 border border-amber-200 rounded-md px-3 py-2">
                  Save your new room types first to target them individually. Unsaved room drafts are hidden from this list.
                </div>
              )}

              <div className="flex items-center justify-between gap-3">
                <div>
                  <label className="text-sm font-medium">Active</label>
                  <p className="text-xs text-muted-foreground">Inactive extras stay hidden from booking flows.</p>
                </div>
                <label className="inline-flex items-center cursor-pointer">
                  <input
                    type="checkbox"
                    className="sr-only"
                    checked={form.is_active}
                    onChange={(e) => setForm((prev) => ({ ...prev, is_active: e.target.checked }))}
                  />
                  <span className={`w-11 h-6 flex items-center rounded-full p-1 transition-colors ${form.is_active ? 'bg-primary' : 'bg-muted'}`}>
                    <span className={`bg-background w-4 h-4 rounded-full shadow transform transition-transform ${form.is_active ? 'translate-x-5' : ''}`} />
                  </span>
                </label>
              </div>
            </div>

            <div className="flex items-center justify-end gap-3 mt-6">
              <button
                onClick={() => {
                  resetForm();
                  setShowForm(false);
                }}
                className="inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium bg-muted text-muted-foreground hover:bg-muted/80 h-10 px-4 py-2"
              >
                Cancel
              </button>
              <button
                onClick={handleSave}
                disabled={isLoading}
                className="inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 bg-primary text-primary-foreground hover:bg-primary/90 h-10 px-4 py-2"
              >
                {isLoading ? 'Saving...' : editingIndex !== null ? 'Update Extra' : 'Add Extra'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

