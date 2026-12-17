'use client';

import Image from 'next/image';
import React, { useEffect, useMemo, useRef, useState } from 'react';

import { getCurrencyFromCountry, getCurrencySymbol } from '@/utils/currency';

type Mode = 'onboarding' | 'settings';

export type RoomCategory = 'Single' | 'Double' | 'Family' | 'Apartment' | 'Suite';

export type RoomType = {
  id?: number;
  name: string;
  category?: RoomCategory | string;
  description?: string;
  price_per_night: number;
  currency: string;
  max_guests: number;
  inventory_count: number;
  min_stay_nights?: number;
  max_stay_nights?: number;
  images?: string[];
  is_active: boolean;
};

type RoomTypeFormProps = {
  initialRooms?: RoomType[];
  mode?: Mode; // controls title/subtitle behavior when embedded in onboarding vs settings
  country?: string; // if not provided, will attempt loading from organization
  onChange?: (rooms: RoomType[]) => void;
  onSubmit?: (rooms: RoomType[]) => void | Promise<void>;
};

const defaultRoom: RoomType = {
  name: '',
  category: '',
  description: '',
  price_per_night: 0,
  currency: '',
  max_guests: 1,
  inventory_count: 1,
  min_stay_nights: 1,
  max_stay_nights: undefined,
  images: [],
  is_active: true,
};

const mapRoomFromSource = (room: any): RoomType => {
  const parsedImages = (() => {
    if (Array.isArray(room?.images)) {
      return room.images.filter((img: unknown) => typeof img === 'string') as string[];
    }
    if (typeof room?.imagesJson === 'string') {
      try {
        const json = JSON.parse(room.imagesJson);
        if (Array.isArray(json)) {
          return json.filter((img: unknown) => typeof img === 'string') as string[];
        }
      } catch (e) {
        console.warn('Failed to parse room images JSON', e);
      }
    }
    return [] as string[];
  })();

  const pricePerNight = Number(room?.price_per_night ?? room?.pricePerNight ?? 0);
  const maxGuests = Number(room?.max_guests ?? room?.maxGuests ?? 1);
  const inventoryCount = Number(room?.inventory_count ?? room?.inventoryCount ?? 1);
  const minStay = room?.min_stay_nights ?? room?.minStayNights;
  const maxStay = room?.max_stay_nights ?? room?.maxStayNights;

  return {
    id: room?.id !== undefined && room?.id !== null ? Number(room.id) : undefined,
    name: String(room?.name ?? '').trim(),
    category: room?.category ?? '',
    description: room?.description ? String(room.description).trim() : '',
    price_per_night: Number.isFinite(pricePerNight) ? pricePerNight : 0,
    currency: String(room?.currency ?? '').toUpperCase() || '',
    max_guests: Number.isFinite(maxGuests) ? maxGuests : 1,
    inventory_count: Number.isFinite(inventoryCount) ? inventoryCount : 1,
    min_stay_nights: Number.isFinite(Number(minStay)) ? Number(minStay) : undefined,
    max_stay_nights: Number.isFinite(Number(maxStay)) ? Number(maxStay) : undefined,
    images: parsedImages,
    is_active: room?.is_active !== false,
  };
};

export default function RoomTypeForm(props: RoomTypeFormProps) {
  const { initialRooms, mode = 'settings', onChange, onSubmit, country: countryProp } = props;

  const [userCountry, setUserCountry] = useState<string>('GB');
  const [rooms, setRooms] = useState<RoomType[]>(() =>
    initialRooms && Array.isArray(initialRooms) ? initialRooms.map(mapRoomFromSource) : [],
  );
  const [showForm, setShowForm] = useState(false);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [form, setForm] = useState<RoomType>({ ...defaultRoom });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [isSaving, setIsSaving] = useState(false);
  // Sync rooms when parent initialRooms changes (e.g., loaded from DB)
  React.useEffect(() => {
    if (initialRooms && Array.isArray(initialRooms)) {
      setRooms(initialRooms.map(mapRoomFromSource));
    }
  }, [initialRooms]);

  // For image preview of local uploads (object URLs)
  const [previewUrls, setPreviewUrls] = useState<string[]>([]);
  const objectUrlsRef = useRef<string[]>([]);

  // Track and update country
  useEffect(() => {
    if (countryProp) {
      setUserCountry(countryProp);
    }
  }, [countryProp]);

  // Track if we've loaded room types from DB
  const hasLoadedRoomsRef = useRef(false);
  const cacheKey = 'room_types_form_data';
  const cacheTimestampKey = 'room_types_form_timestamp';
  const cacheTTL = 30000; // 30 seconds

  // Load room types from database when in settings mode
  useEffect(() => {
    let cancelled = false;
    async function loadRooms() {
      // Only load if in settings mode and we haven't loaded yet
      if (mode !== 'settings' || hasLoadedRoomsRef.current || initialRooms) {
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
              const normalized = Array.isArray(parsed) ? parsed.map(mapRoomFromSource) : [];
              setRooms(normalized);
              hasLoadedRoomsRef.current = true;

              return; // Skip API call
            } catch (e) {
              console.error('Error parsing cached room types:', e);
            }
          }
        }

        // Prevent duplicate loads if already loaded in this session
        if (hasLoadedRoomsRef.current) {
          return;
        }
      }

      try {
        const { loadRoomTypes } = await import('@/app/actions/room-types');
        const result = await loadRoomTypes();
        if (!cancelled && result?.success && Array.isArray(result.data)) {
          setRooms(result.data.map(mapRoomFromSource));
          hasLoadedRoomsRef.current = true;

          // Cache the data
          if (mode === 'settings' && typeof window !== 'undefined') {
            try {
              sessionStorage.setItem(cacheKey, JSON.stringify(result.data));
              sessionStorage.setItem(cacheTimestampKey, Date.now().toString());
            } catch (e) {
              console.error('Error caching room types:', e);
            }
          }
        }
      } catch (e) {
        console.error('[RoomTypeForm] Error loading room types:', e);
      }
    }
    void loadRooms();
    return () => {
      cancelled = true;
    };
  }, [mode, initialRooms]);

  // Attempt to load user's country from organization when not provided
  const hasLoadedRef = useRef(false);
  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (countryProp || hasLoadedRef.current) {
        return;
      }
      try {
        const orgMod = await import('@/app/actions/organization');
        const orgResult = await orgMod.loadOrganization();
        const country = orgResult?.data?.country;
        if (!cancelled && orgResult?.success && country) {
          setUserCountry(country);
          // Update default currency from country
          setForm(prev => ({ ...prev, currency: getCurrencyFromCountry(country) }));
        }
      } catch {
        // noop
      } finally {
        hasLoadedRef.current = true;
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [countryProp]);

  // Ensure currency defaults from country if not set
  useEffect(() => {
    if (!form.currency) {
      setForm(prev => ({ ...prev, currency: getCurrencyFromCountry(userCountry) }));
    }
  }, [form.currency, userCountry]);

  useEffect(() => {
    const urls = objectUrlsRef.current;
    return () => {
      urls.forEach(url => URL.revokeObjectURL(url));
    };
  }, []);

  const title = useMemo(() => (mode === 'onboarding' ? 'Step 2: Add Your Rooms' : 'Room Types'), [mode]);
  const subtitle = useMemo(
    () => 'Define a room type guests can book, including price, capacity, and stay limits.',
    [],
  );

  const setField = <K extends keyof RoomType>(key: K, value: RoomType[K]) => {
    setForm(prev => ({ ...prev, [key]: value }));
    setErrors(prev => ({ ...prev, [String(key)]: '' }));
  };

  const onImagesSelected = (files: FileList | null) => {
    if (!files || files.length === 0) {
      return;
    }
    const newUrls: string[] = [];
    Array.from(files).forEach((file) => {
      const url = URL.createObjectURL(file);
      objectUrlsRef.current.push(url);
      newUrls.push(url);
    });
    const combined = [...previewUrls, ...newUrls];
    setPreviewUrls(combined);
    setField('images', combined);
  };

  const removeImageAt = (idx: number) => {
    setPreviewUrls((prev) => {
      const next = prev.filter((_, i) => i !== idx);
      setField('images', next);
      return next;
    });
  };

  const validate = (): boolean => {
    const next: Record<string, string> = {};
    if (!form.name || form.name.trim().length === 0) {
      next.name = 'Room name is required';
    }
    if (form.price_per_night === undefined || form.price_per_night === null || Number.isNaN(Number(form.price_per_night)) || Number(form.price_per_night) < 0) {
      next.price_per_night = 'Price per night must be 0 or more';
    }
    if (form.max_guests === undefined || Number.isNaN(Number(form.max_guests)) || Number(form.max_guests) < 1) {
      next.max_guests = 'Max guests must be at least 1';
    }
    if (form.inventory_count === undefined || Number.isNaN(Number(form.inventory_count)) || Number(form.inventory_count) < 1) {
      next.inventory_count = 'Total rooms must be at least 1';
    }
    if (form.min_stay_nights !== undefined && form.max_stay_nights !== undefined) {
      if (!Number.isNaN(Number(form.min_stay_nights)) && !Number.isNaN(Number(form.max_stay_nights)) && Number(form.max_stay_nights) < Number(form.min_stay_nights)) {
        next.max_stay_nights = 'Max stay cannot be less than min stay';
      }
    }
    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const saveRow = async () => {
    if (!validate()) {
      return;
    }
    setIsSaving(true);
    try {
      const payload: RoomType = {
        id: editingIndex !== null ? rooms[editingIndex!]?.id : undefined,
        name: String(form.name).trim(),
        category: (form.category as RoomCategory) || undefined,
        description: form.description?.trim() || undefined,
        price_per_night: Number(form.price_per_night),
        currency: form.currency || getCurrencyFromCountry(userCountry),
        max_guests: Number(form.max_guests),
        inventory_count: Number(form.inventory_count),
        min_stay_nights: form.min_stay_nights !== undefined && form.min_stay_nights !== null ? Number(form.min_stay_nights) : undefined,
        max_stay_nights: form.max_stay_nights !== undefined && form.max_stay_nights !== null ? Number(form.max_stay_nights) : undefined,
        images: (previewUrls && previewUrls.length > 0) ? previewUrls : undefined,
        is_active: Boolean(form.is_active),
      };

      const updated = editingIndex !== null
        ? rooms.map((r, i) => (i === editingIndex ? payload : r))
        : [...rooms, payload];
      setRooms(updated);
      onChange?.(updated);

      // Immediately persist to database
      try {
        const { saveRoomTypes: saveRoomTypesAction } = await import('@/app/actions/room-types');
        const result = await saveRoomTypesAction(updated);
        if (!result.success) {
          console.error('Failed to save room type to database:', result.error);
          // Don't throw - still update UI, but log error
        }
      } catch (dbError) {
        console.error('Error saving room type to database:', dbError);
        // Don't throw - still update UI, but log error
      }

      setForm({ ...defaultRoom, currency: payload.currency });
      setPreviewUrls([]);
      setEditingIndex(null);
      setShowForm(false);
    } finally {
      setIsSaving(false);
    }
  };

  const openForm = () => {
    setForm(prev => ({ ...defaultRoom, currency: prev.currency || getCurrencyFromCountry(userCountry) }));
    setPreviewUrls([]);
    setErrors({});
    setEditingIndex(null);
    setShowForm(true);
  };

  const editRoom = (index: number) => {
    const row = rooms[index];
    if (!row) {
      return;
    }
    setEditingIndex(index);
    setForm({
      ...defaultRoom,
      ...row,
      price_per_night: Number(row.price_per_night || 0),
      max_guests: Number(row.max_guests || 1),
      inventory_count: Number(row.inventory_count || 1),
      min_stay_nights: row.min_stay_nights !== undefined ? Number(row.min_stay_nights) : undefined,
      max_stay_nights: row.max_stay_nights !== undefined ? Number(row.max_stay_nights) : undefined,
      is_active: Boolean(row.is_active),
    });
    setPreviewUrls(row.images || []);
    setErrors({});
    setShowForm(true);
  };

  const deleteRoom = async (index: number) => {
    const updated = rooms.filter((_, i) => i !== index);
    setRooms(updated);
    onChange?.(updated);

    // Immediately persist deletion to database
    try {
      const { saveRoomTypes: saveRoomTypesAction } = await import('@/app/actions/room-types');
      const result = await saveRoomTypesAction(updated);
      if (!result.success) {
        console.error('Failed to delete room type from database:', result.error);
      }
    } catch (dbError) {
      console.error('Error deleting room type from database:', dbError);
    }
  };

  // Always display currency based on selected country
  const userCurrency = getCurrencyFromCountry(userCountry);
  const currencySymbol = getCurrencySymbol(userCurrency);

  return (
    <div className="rounded-lg border border-border bg-card p-6">
      {mode === 'onboarding' && (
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
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Room</th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Category</th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Price/Night</th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Max Guests</th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Inventory</th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Status</th>
              <th className="px-3 py-2 text-left font-medium text-muted-foreground">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rooms.map((r, i) => (
              <tr key={r.id ?? r.name}>
                <td className="px-3 py-2 text-card-foreground">{r.name || 'Room name'}</td>
                <td className="px-3 py-2 text-card-foreground">{r.category || '-'}</td>
                <td className="px-3 py-2 text-card-foreground">
                  {currencySymbol}
                  {Number(r.price_per_night || 0).toFixed(2)}
                </td>
                <td className="px-3 py-2 text-card-foreground">{r.max_guests || '-'}</td>
                <td className="px-3 py-2 text-card-foreground">{r.inventory_count || '-'}</td>
                <td className="px-3 py-2 text-card-foreground">{r.is_active ? 'Active' : 'Inactive'}</td>
                <td className="px-3 py-2">
                  <div className="flex gap-2">
                    <button type="button" onClick={() => editRoom(i)} className="rounded px-2 py-1 text-sm text-blue-600 hover:bg-blue-50 hover:text-blue-800">Edit</button>
                    <button type="button" onClick={() => deleteRoom(i)} className="rounded px-2 py-1 text-sm text-red-600 hover:bg-red-50 hover:text-red-800">Delete</button>
                  </div>
                </td>
              </tr>
            ))}
            {rooms.length === 0 && (
              <tr>
                <td colSpan={7} className="px-3 py-4 text-center text-muted-foreground">No room types added yet</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="mt-6 flex gap-3">
        <button type="button" onClick={openForm} className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground ring-offset-background transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50">
          + Add Room Type
        </button>
        {mode === 'settings' && (
          <button
            type="button"
            onClick={async () => {
              await onSubmit?.(rooms);
            }}
            className="rounded-md bg-secondary px-4 py-2 text-sm text-secondary-foreground hover:bg-secondary/80 disabled:opacity-50"
          >
            Save Room Types
          </button>
        )}
      </div>

      {showForm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
          <div className="mx-4 max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-lg border border-border bg-background p-6">
            <h3 className="mb-4 text-lg font-semibold">{editingIndex !== null ? 'Edit Room Type' : 'Add New Room Type'}</h3>

            <div className="grid grid-cols-1 gap-6">
              <div>
                <h4 className="mb-3 text-sm font-medium text-card-foreground">🏷️ Basic Info</h4>
                <div className="grid gap-4 md:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-sm font-medium">
                      🏷️ Room Name / Type
                      <span className="text-red-500">*</span>

                      <input type="text" value={form.name} onChange={e => setField('name', e.target.value)} className="w-full rounded-md border border-input bg-background px-3 py-2" placeholder="e.g., Deluxe Room" />
                    </label>
                    {errors.name && <p className="mt-1 text-xs text-red-600">{errors.name}</p>}
                  </div>
                  <div>
                    <label className="mb-1 block text-sm font-medium">
                      Category
                      <select value={form.category || ''} onChange={e => setField('category', e.target.value as RoomCategory)} className="w-full rounded-md border border-input bg-background px-3 py-2">
                        <option value="">Select category (optional)</option>
                        <option value="Single">Single</option>
                        <option value="Double">Double</option>
                        <option value="Family">Family</option>
                        <option value="Apartment">Apartment</option>
                        <option value="Suite">Suite</option>
                      </select>
                    </label>
                  </div>
                </div>
              </div>

              <div>
                <label className="mb-1 block text-sm font-medium">
                  Description / Amenities
                  <textarea value={form.description || ''} onChange={e => setField('description', e.target.value)} className="w-full rounded-md border border-input bg-background px-3 py-2" placeholder="e.g., Balcony, WiFi, Air Conditioning, Breakfast included" rows={3} />
                </label>
              </div>

              <div className="mt-2 border-t pt-4">
                <h4 className="mb-3 text-sm font-medium text-card-foreground">💵 Pricing</h4>
                <div className="grid gap-4 md:grid-cols-2">
                  <div>
                    <span className="mb-1 block text-sm font-medium">
                      💵 Price per Night
                      <span className="text-red-500">*</span>
                    </span>
                    <div className="flex items-center gap-2">
                      <span className="text-sm text-muted-foreground">{currencySymbol}</span>
                      <input type="number" min={0} step="0.01" value={form.price_per_night} onChange={e => setField('price_per_night', Number(e.target.value))} className="w-full rounded-md border border-input bg-background px-3 py-2" placeholder="0.00" />
                    </div>
                    {errors.price_per_night && <p className="mt-1 text-xs text-red-600">{errors.price_per_night}</p>}
                  </div>
                  <div>
                    <span className="mb-1 block text-sm font-medium">Status</span>
                    <div className="flex h-10 items-center gap-2">
                      <input id="is_active" type="checkbox" checked={form.is_active} onChange={e => setField('is_active', e.target.checked)} className="size-4" />
                      <label htmlFor="is_active" className="select-none text-sm text-card-foreground">Active / Available</label>
                    </div>
                  </div>
                </div>
              </div>

              <div className="border-t pt-4">
                <h4 className="mb-3 text-sm font-medium text-card-foreground">👥 Capacity & Bedding</h4>
                <div className="grid gap-4 md:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-sm font-medium">
                      👥 Max Guests
                      <span className="text-red-500">*</span>

                      <input type="number" min={1} step={1} value={form.max_guests} onChange={e => setField('max_guests', Number(e.target.value))} className="w-full rounded-md border border-input bg-background px-3 py-2" placeholder="e.g., 2" />
                    </label>
                    {errors.max_guests && <p className="mt-1 text-xs text-red-600">{errors.max_guests}</p>}
                  </div>
                  <div>
                    <label className="mb-1 block text-sm font-medium">
                      Total Rooms Available
                      <span className="text-red-500">*</span>

                      <input type="number" min={1} step={1} value={form.inventory_count} onChange={e => setField('inventory_count', Number(e.target.value))} className="w-full rounded-md border border-input bg-background px-3 py-2" placeholder="e.g., 5" />
                    </label>
                    {errors.inventory_count && <p className="mt-1 text-xs text-red-600">{errors.inventory_count}</p>}
                  </div>
                </div>
              </div>

              <div className="border-t pt-4">
                <h4 className="mb-3 text-sm font-medium text-card-foreground">⏳ Stay Rules</h4>
                <div className="grid gap-4 md:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-sm font-medium">
                      ⏳ Min Stay Nights
                      <input type="number" min={1} step={1} value={form.min_stay_nights ?? ''} onChange={e => setField('min_stay_nights', e.target.value === '' ? undefined : Number(e.target.value))} className="w-full rounded-md border border-input bg-background px-3 py-2" placeholder="Default 1" />
                    </label>
                  </div>
                  <div>
                    <label className="mb-1 block text-sm font-medium">
                      ⏳ Max Stay Nights
                      <input type="number" min={1} step={1} value={form.max_stay_nights ?? ''} onChange={e => setField('max_stay_nights', e.target.value === '' ? undefined : Number(e.target.value))} className="w-full rounded-md border border-input bg-background px-3 py-2" placeholder="Optional" />
                    </label>
                    {errors.max_stay_nights && <p className="mt-1 text-xs text-red-600">{errors.max_stay_nights}</p>}
                  </div>
                </div>
              </div>

              <div className="border-t pt-4">
                <h4 className="mb-3 text-sm font-medium text-card-foreground">🖼️ Images</h4>
                <label className="mb-1 block text-sm font-medium">
                  Upload Room Images
                  <input type="file" accept="image/*" multiple onChange={e => onImagesSelected(e.target.files)} className="block w-full text-sm text-muted-foreground file:mr-4 file:rounded-md file:border-0 file:bg-secondary file:px-3 file:py-2 file:text-sm file:font-medium file:text-secondary-foreground hover:file:bg-secondary/80" />
                </label>
                {previewUrls.length > 0 && (
                  <div className="mt-3 grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-6">
                    {previewUrls.map((url, idx) => (
                      <div key={url} className="group relative aspect-square w-full overflow-hidden rounded-md border border-border">
                        <Image unoptimized width={160} height={160} src={url} alt={`room-${idx}`} className="size-full object-cover" />
                        <button
                          type="button"
                          aria-label="Remove image"
                          onClick={() => removeImageAt(idx)}
                          className="absolute right-1 top-1 hidden size-7 items-center justify-center rounded-full bg-black/60 text-xs text-white group-hover:flex"
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="mt-6 flex gap-3">
              <button type="button" onClick={saveRow} disabled={isSaving} className="flex-1 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50">
                {isSaving ? 'Saving…' : (editingIndex !== null ? 'Update Room Type' : 'Add Room Type')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowForm(false);
                  setEditingIndex(null);
                }}
                disabled={isSaving}
                className="flex-1 rounded-md bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground hover:bg-secondary/80 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
