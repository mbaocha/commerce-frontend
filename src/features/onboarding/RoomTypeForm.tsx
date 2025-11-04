'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { getCurrencyFromCountry, getCurrencySymbol } from '@/utils/currency';

type Mode = 'onboarding' | 'settings';

export type RoomCategory = 'Single' | 'Double' | 'Family' | 'Apartment' | 'Suite';

export interface RoomType {
  id?: number;
  name: string;
  category?: RoomCategory | '';
  description?: string;
  price_per_night: number;
  currency: string;
  max_guests: number;
  inventory_count: number;
  min_stay_nights?: number;
  max_stay_nights?: number;
  images?: string[];
  is_active: boolean;
  extra_bed_allowed?: number;
  extra_bed_fee?: number;
}

interface RoomTypeFormProps {
  initialRooms?: RoomType[];
  mode?: Mode; // controls title/subtitle behavior when embedded in onboarding vs settings
  country?: string; // if not provided, will attempt loading from organization
  onChange?: (rooms: RoomType[]) => void;
  onSubmit?: (rooms: RoomType[]) => void | Promise<void>;
}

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
  extra_bed_allowed: 0,
  extra_bed_fee: undefined,
};

export default function RoomTypeForm(props: RoomTypeFormProps) {
  const { initialRooms, mode = 'settings', onChange, onSubmit, country: countryProp } = props;

  const [userCountry, setUserCountry] = useState<string>('GB');
  const [rooms, setRooms] = useState<RoomType[]>(initialRooms || []);
  const [showForm, setShowForm] = useState(false);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [form, setForm] = useState<RoomType>({ ...defaultRoom });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [isSaving, setIsSaving] = useState(false);
  // Sync rooms when parent initialRooms changes (e.g., loaded from DB)
  React.useEffect(() => {
    if (initialRooms && Array.isArray(initialRooms)) {
      setRooms(initialRooms);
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
          const age = Date.now() - parseInt(cachedTimestamp, 10);
          if (age < cacheTTL && !cancelled) {
            try {
              const parsed = JSON.parse(cachedData);
              setRooms(parsed);
              hasLoadedRoomsRef.current = true;
              console.log('[RoomTypeForm] using cached data, rooms len=', parsed.length);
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
          console.log('[RoomTypeForm] Loaded room types from DB:', result.data.length);
          setRooms(result.data);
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
    return () => { cancelled = true; };
  }, [mode, initialRooms]);

  // Attempt to load user's country from organization when not provided
  const hasLoadedRef = useRef(false);
  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (countryProp || hasLoadedRef.current) return;
      try {
        const orgMod = await import('@/app/actions/organization');
        const orgResult = await orgMod.loadOrganization();
        if (!cancelled && orgResult?.success && orgResult.data?.country) {
          setUserCountry(orgResult.data.country);
          // Update default currency from country
          setForm(prev => ({ ...prev, currency: getCurrencyFromCountry(orgResult.data.country) }));
        }
      } catch (e) {
        // noop
      } finally {
        hasLoadedRef.current = true;
      }
    }
    void load();
    return () => { cancelled = true; };
  }, [countryProp]);

  // Ensure currency defaults from country if not set
  useEffect(() => {
    if (!form.currency) {
      setForm(prev => ({ ...prev, currency: getCurrencyFromCountry(userCountry) }));
    }
  }, [userCountry]);

  useEffect(() => {
    return () => {
      objectUrlsRef.current.forEach(url => URL.revokeObjectURL(url));
    };
  }, []);

  const title = useMemo(() => (mode === 'onboarding' ? 'Step 2: Add Your Rooms' : 'Room Types'), [mode]);
  const subtitle = useMemo(
    () => 'Define a room type guests can book, including price, capacity, and stay limits.',
    []
  );

  const setField = <K extends keyof RoomType>(key: K, value: RoomType[K]) => {
    setForm(prev => ({ ...prev, [key]: value }));
    setErrors(prev => ({ ...prev, [String(key)]: '' }));
  };

  const onImagesSelected = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const newUrls: string[] = [];
    Array.from(files).forEach(file => {
      const url = URL.createObjectURL(file);
      objectUrlsRef.current.push(url);
      newUrls.push(url);
    });
    const combined = [...previewUrls, ...newUrls];
    setPreviewUrls(combined);
    setField('images', combined);
  };

  const removeImageAt = (idx: number) => {
    setPreviewUrls(prev => {
      const next = prev.filter((_, i) => i !== idx);
      setField('images', next);
      return next;
    });
  };

  const validate = (): boolean => {
    const next: Record<string, string> = {};
    if (!form.name || form.name.trim().length === 0) next.name = 'Room name is required';
    if (form.price_per_night === undefined || form.price_per_night === null || isNaN(Number(form.price_per_night)) || Number(form.price_per_night) < 0) {
      next.price_per_night = 'Price per night must be 0 or more';
    }
    if (form.max_guests === undefined || isNaN(Number(form.max_guests)) || Number(form.max_guests) < 1) {
      next.max_guests = 'Max guests must be at least 1';
    }
    if (form.inventory_count === undefined || isNaN(Number(form.inventory_count)) || Number(form.inventory_count) < 1) {
      next.inventory_count = 'Total rooms must be at least 1';
    }
    if (form.min_stay_nights !== undefined && form.max_stay_nights !== undefined) {
      if (!isNaN(Number(form.min_stay_nights)) && !isNaN(Number(form.max_stay_nights)) && Number(form.max_stay_nights) < Number(form.min_stay_nights)) {
        next.max_stay_nights = 'Max stay cannot be less than min stay';
      }
    }
    if (form.extra_bed_allowed !== undefined) {
      const val = Number(form.extra_bed_allowed);
      if (isNaN(val) || val < 0) next.extra_bed_allowed = 'Extra beds allowed must be 0 or more';
    }
    if (form.extra_bed_fee !== undefined) {
      const val = Number(form.extra_bed_fee);
      if (isNaN(val) || val < 0) next.extra_bed_fee = 'Extra bed fee must be 0 or more';
    }
    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const saveRow = async () => {
    if (!validate()) return;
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
        extra_bed_allowed: form.extra_bed_allowed !== undefined && form.extra_bed_allowed !== null ? Number(form.extra_bed_allowed) : 0,
        extra_bed_fee: form.extra_bed_fee !== undefined && form.extra_bed_fee !== null && String(form.extra_bed_fee) !== '' ? Number(form.extra_bed_fee) : undefined,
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
      extra_bed_allowed: row.extra_bed_allowed !== undefined ? Number(row.extra_bed_allowed) : 0,
      extra_bed_fee: row.extra_bed_fee !== undefined ? Number(row.extra_bed_fee) : undefined,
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
    <div className="bg-card border border-border rounded-lg p-6">
      {mode === 'onboarding' && (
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
              <th className="text-left font-medium px-3 py-2 text-muted-foreground">Room</th>
              <th className="text-left font-medium px-3 py-2 text-muted-foreground">Category</th>
              <th className="text-left font-medium px-3 py-2 text-muted-foreground">Price/Night</th>
              <th className="text-left font-medium px-3 py-2 text-muted-foreground">Max Guests</th>
              <th className="text-left font-medium px-3 py-2 text-muted-foreground">Inventory</th>
              <th className="text-left font-medium px-3 py-2 text-muted-foreground">Status</th>
              <th className="text-left font-medium px-3 py-2 text-muted-foreground">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rooms.map((r, i) => (
              <tr key={`${r.name}-${i}`}>
                <td className="px-3 py-2 text-card-foreground">{r.name || 'Room name'}</td>
                <td className="px-3 py-2 text-card-foreground">{r.category || '-'}</td>
                <td className="px-3 py-2 text-card-foreground">{currencySymbol}{Number(r.price_per_night || 0).toFixed(2)}</td>
                <td className="px-3 py-2 text-card-foreground">{r.max_guests || '-'}</td>
                <td className="px-3 py-2 text-card-foreground">{r.inventory_count || '-'}</td>
                <td className="px-3 py-2 text-card-foreground">{r.is_active ? 'Active' : 'Inactive'}</td>
                <td className="px-3 py-2">
                  <div className="flex gap-2">
                    <button onClick={() => editRoom(i)} className="text-blue-600 hover:text-blue-800 text-sm px-2 py-1 rounded hover:bg-blue-50">Edit</button>
                    <button onClick={() => deleteRoom(i)} className="text-red-600 hover:text-red-800 text-sm px-2 py-1 rounded hover:bg-red-50">Delete</button>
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
        <button onClick={openForm} className="inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 bg-primary text-primary-foreground hover:bg-primary/90 h-10 px-4 py-2">
          + Add Room Type
        </button>
        {mode === 'settings' && (
          <button onClick={async () => { await onSubmit?.(rooms); }} className="px-4 py-2 text-sm rounded-md bg-secondary text-secondary-foreground hover:bg-secondary/80 disabled:opacity-50">
            Save Room Types
          </button>
        )}
      </div>

      {showForm && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-background rounded-lg border border-border p-6 w-full max-w-2xl mx-4 max-h-[90vh] overflow-y-auto">
            <h3 className="text-lg font-semibold mb-4">{editingIndex !== null ? 'Edit Room Type' : 'Add New Room Type'}</h3>

            <div className="grid grid-cols-1 gap-6">
              <div>
                <h4 className="text-sm font-medium mb-3 text-card-foreground">🏷️ Basic Info</h4>
                <div className="grid md:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-medium mb-1">🏷️ Room Name / Type<span className="text-red-500">*</span></label>
                    <input type="text" value={form.name} onChange={(e) => setField('name', e.target.value)} className="w-full px-3 py-2 border border-input rounded-md bg-background" placeholder="e.g., Deluxe Room" />
                    {errors.name && <p className="mt-1 text-xs text-red-600">{errors.name}</p>}
                  </div>
                  <div>
                    <label className="block text-sm font-medium mb-1">Category</label>
                    <select value={form.category || ''} onChange={(e) => setField('category', e.target.value as RoomCategory)} className="w-full px-3 py-2 border border-input rounded-md bg-background">
                      <option value="">Select category (optional)</option>
                      <option value="Single">Single</option>
                      <option value="Double">Double</option>
                      <option value="Family">Family</option>
                      <option value="Apartment">Apartment</option>
                      <option value="Suite">Suite</option>
                    </select>
                  </div>
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium mb-1">Description / Amenities</label>
                <textarea value={form.description || ''} onChange={(e) => setField('description', e.target.value)} className="w-full px-3 py-2 border border-input rounded-md bg-background" placeholder="e.g., Balcony, WiFi, Air Conditioning, Breakfast included" rows={3} />
              </div>

              <div className="border-t pt-4 mt-2">
                <h4 className="text-sm font-medium mb-3 text-card-foreground">💵 Pricing</h4>
                <div className="grid md:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-medium mb-1">💵 Price per Night<span className="text-red-500">*</span></label>
                    <div className="flex items-center gap-2">
                      <span className="text-sm text-muted-foreground">{currencySymbol}</span>
                      <input type="number" min={0} step="0.01" value={form.price_per_night} onChange={(e) => setField('price_per_night', Number(e.target.value))} className="w-full px-3 py-2 border border-input rounded-md bg-background" placeholder="0.00" />
                    </div>
                    {errors.price_per_night && <p className="mt-1 text-xs text-red-600">{errors.price_per_night}</p>}
                  </div>
                  <div>
                    <label className="block text-sm font-medium mb-1">Status</label>
                    <div className="flex items-center gap-2 h-10">
                      <input id="is_active" type="checkbox" checked={form.is_active} onChange={(e) => setField('is_active', e.target.checked)} className="h-4 w-4" />
                      <label htmlFor="is_active" className="text-sm text-card-foreground select-none">Active / Available</label>
                    </div>
                  </div>
                </div>
              </div>

              <div className="border-t pt-4">
                <h4 className="text-sm font-medium mb-3 text-card-foreground">👥 Capacity & Bedding</h4>
                <div className="grid md:grid-cols-3 gap-4">
                  <div>
                    <label className="block text-sm font-medium mb-1">👥 Max Guests<span className="text-red-500">*</span></label>
                    <input type="number" min={1} step={1} value={form.max_guests} onChange={(e) => setField('max_guests', Number(e.target.value))} className="w-full px-3 py-2 border border-input rounded-md bg-background" placeholder="e.g., 2" />
                    {errors.max_guests && <p className="mt-1 text-xs text-red-600">{errors.max_guests}</p>}
                  </div>
                  <div>
                    <label className="block text-sm font-medium mb-1">Total Rooms Available<span className="text-red-500">*</span></label>
                    <input type="number" min={1} step={1} value={form.inventory_count} onChange={(e) => setField('inventory_count', Number(e.target.value))} className="w-full px-3 py-2 border border-input rounded-md bg-background" placeholder="e.g., 5" />
                    {errors.inventory_count && <p className="mt-1 text-xs text-red-600">{errors.inventory_count}</p>}
                  </div>
                  <div>
                    <label className="block text-sm font-medium mb-1">Extra Beds Allowed</label>
                    <input type="number" min={0} step={1} value={form.extra_bed_allowed ?? 0} onChange={(e) => setField('extra_bed_allowed', Number(e.target.value))} className="w-full px-3 py-2 border border-input rounded-md bg-background" placeholder="0" />
                    <p className="mt-1 text-xs text-muted-foreground">Number of additional beds that can be arranged beyond base capacity.</p>
                    {errors.extra_bed_allowed && <p className="mt-1 text-xs text-red-600">{errors.extra_bed_allowed}</p>}
                  </div>
                </div>
                {(Number(form.extra_bed_allowed || 0) > 0) && (
                  <div className="mt-4 grid md:grid-cols-3 gap-4">
                    <div className="md:col-span-1">
                      <label className="block text-sm font-medium mb-1">Extra Bed Fee (per night)</label>
                      <div className="flex items-center gap-2">
                        <span className="text-sm text-muted-foreground">{currencySymbol}</span>
                        <input type="number" min={0} step="0.01" value={form.extra_bed_fee ?? ''} onChange={(e) => setField('extra_bed_fee', e.target.value === '' ? undefined : Number(e.target.value))} className="w-full px-3 py-2 border border-input rounded-md bg-background" placeholder="0.00" />
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">Leave blank if extra bed is free.</p>
                      {errors.extra_bed_fee && <p className="mt-1 text-xs text-red-600">{errors.extra_bed_fee}</p>}
                    </div>
                  </div>
                )}
              </div>

              <div className="border-t pt-4">
                <h4 className="text-sm font-medium mb-3 text-card-foreground">⏳ Stay Rules</h4>
                <div className="grid md:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-medium mb-1">⏳ Min Stay Nights</label>
                    <input type="number" min={1} step={1} value={form.min_stay_nights ?? ''} onChange={(e) => setField('min_stay_nights', e.target.value === '' ? undefined : Number(e.target.value))} className="w-full px-3 py-2 border border-input rounded-md bg-background" placeholder="Default 1" />
                  </div>
                  <div>
                    <label className="block text-sm font-medium mb-1">⏳ Max Stay Nights</label>
                    <input type="number" min={1} step={1} value={form.max_stay_nights ?? ''} onChange={(e) => setField('max_stay_nights', e.target.value === '' ? undefined : Number(e.target.value))} className="w-full px-3 py-2 border border-input rounded-md bg-background" placeholder="Optional" />
                    {errors.max_stay_nights && <p className="mt-1 text-xs text-red-600">{errors.max_stay_nights}</p>}
                  </div>
                </div>
              </div>

              <div className="border-t pt-4">
                <h4 className="text-sm font-medium mb-3 text-card-foreground">🖼️ Images</h4>
                <label className="block text-sm font-medium mb-1">Upload Room Images</label>
                <input type="file" accept="image/*" multiple onChange={(e) => onImagesSelected(e.target.files)} className="block w-full text-sm text-muted-foreground file:mr-4 file:rounded-md file:border-0 file:bg-secondary file:px-3 file:py-2 file:text-sm file:font-medium file:text-secondary-foreground hover:file:bg-secondary/80" />
                {previewUrls.length > 0 && (
                  <div className="mt-3 grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-3">
                {previewUrls.map((url, idx) => (
                  <div key={`${url}-${idx}`} className="relative w-full aspect-square overflow-hidden rounded-md border border-border group">
                    <img src={url} alt={`room-${idx}`} className="h-full w-full object-cover" />
                    <button
                      type="button"
                      aria-label="Remove image"
                      onClick={() => removeImageAt(idx)}
                      className="absolute top-1 right-1 hidden group-hover:flex items-center justify-center h-7 w-7 rounded-full bg-black/60 text-white text-xs"
                    >
                      ×
                    </button>
                  </div>
                ))}
                  </div>
                )}
              </div>
            </div>

            <div className="flex gap-3 mt-6">
              <button onClick={saveRow} disabled={isSaving} className="flex-1 bg-primary text-primary-foreground hover:bg-primary/90 px-4 py-2 rounded-md text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed">
                {isSaving ? 'Saving…' : (editingIndex !== null ? 'Update Room Type' : 'Add Room Type')}
              </button>
              <button onClick={() => { setShowForm(false); setEditingIndex(null); }} disabled={isSaving} className="flex-1 bg-secondary text-secondary-foreground hover:bg-secondary/80 px-4 py-2 rounded-md text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed">
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}


