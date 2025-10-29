'use client';

import React, { useEffect, useMemo, useState } from 'react';

type Mode = 'onboarding' | 'settings';

export interface StaffMember {
  name: string;
  role: string;
  workStart: string;
  workEnd: string;
  breakStart: string;
  breakEnd: string;
  available: boolean;
}

interface StaffManagerProps {
  initialStaff?: StaffMember[];
  mode?: Mode;
  onChange?: (rows: StaffMember[]) => void;
  onSubmit?: (rows: StaffMember[]) => Promise<void> | void;
}

export default function StaffManager(props: StaffManagerProps) {
  const { initialStaff, mode = 'settings', onChange, onSubmit } = props;
  const [rows, setRows] = useState<StaffMember[]>(initialStaff || []);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [form, setForm] = useState<StaffMember>({ name: '', role: '', workStart: '', workEnd: '', breakStart: '', breakEnd: '', available: true });

  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (initialStaff !== undefined) {
        console.log('StaffManager: Using initialStaff prop');
        setRows(initialStaff);
        return;
      }
      console.log('StaffManager: Loading from server...');
      setIsLoading(true);
      setError(null);
      try {
        const mod = await import('@/app/actions/staff');
        const res = await mod.loadStaff();
        console.log('StaffManager loadStaff result:', res);
        if (!cancelled) {
          if (res?.success) {
            console.log('StaffManager: Setting rows to:', res.data);
            setRows(res.data || []);
          } else {
            console.error('StaffManager: Load failed:', res?.error);
            setError(res?.error || 'Failed to load staff');
            setRows([]); // Ensure rows is set even on error
          }
        }
      } catch (e: any) {
        console.error('StaffManager load error:', e);
        if (!cancelled) {
          setError(e?.message || 'Failed to load staff');
          setRows([]); // Ensure rows is set even on error
        }
      }
      finally { 
        if (!cancelled) {
          console.log('StaffManager: Loading complete');
          setIsLoading(false); 
        }
      }
    }
    load();
    return () => { cancelled = true; };
  }, [initialStaff]);

  const title = useMemo(() => 'Staff', []);

  const setField = (k: keyof StaffMember, v: any) => setForm(prev => ({ ...prev, [k]: v }));
  const openForm = () => { setForm({ name: '', role: '', workStart: '', workEnd: '', breakStart: '', breakEnd: '', available: true }); setEditingIndex(null); setShowForm(true); };
  const edit = (i: number) => { setEditingIndex(i); setForm(rows[i]); setShowForm(true); };
  const saveRow = () => {
    const updated = editingIndex !== null ? rows.map((r, i) => (i === editingIndex ? form : r)) : [...rows, form];
    setRows(updated); onChange?.(updated); setShowForm(false); setEditingIndex(null);
  };
  const deleteAt = (i: number) => { const updated = rows.filter((_, idx) => idx !== i); setRows(updated); onChange?.(updated); };

  const save = async () => {
    setIsLoading(true); setError(null); setSuccess(null);
    try { if (onSubmit) await onSubmit(rows); else { const mod = await import('@/app/actions/staff'); await mod.saveStaff(rows); }
      setSuccess('Staff saved successfully');
    } catch (e:any) { setError(e?.message || 'Failed to save staff'); }
    finally { setIsLoading(false); }
  };

  return (
    <div>
      <h3 className="text-lg font-semibold text-foreground mb-4">{title}</h3>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-muted text-muted-foreground">
            <tr className="border-b border-border">
              <th className="text-left font-medium px-3 py-2">Name</th>
              <th className="text-left font-medium px-3 py-2">Role</th>
              <th className="text-left font-medium px-3 py-2">Working Hours</th>
              <th className="text-left font-medium px-3 py-2">Breaks</th>
              <th className="text-left font-medium px-3 py-2">Available</th>
              <th className="text-left font-medium px-3 py-2">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {isLoading ? (
              <tr><td colSpan={6} className="px-3 py-2 text-center text-muted-foreground">Loading staff...</td></tr>
            ) : rows.length > 0 ? (
              rows.map((m, i) => (
                <tr key={`${m.name}-${i}`}>
                  <td className="px-3 py-2 text-card-foreground">{m.name}</td>
                  <td className="px-3 py-2 text-card-foreground">{m.role}</td>
                  <td className="px-3 py-2 text-card-foreground">{m.workStart}–{m.workEnd}</td>
                  <td className="px-3 py-2 text-card-foreground">{m.breakStart && m.breakEnd ? `${m.breakStart}–${m.breakEnd}` : ''}</td>
                  <td className="px-3 py-2">
                    <span className={`inline-flex items-center px-2 py-1 rounded-full text-xs font-medium ${m.available ? 'bg-green-100 text-green-800' : 'bg-red-100 text-red-800'}`}>{m.available ? 'Available' : 'Unavailable'}</span>
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex gap-2">
                      <button onClick={() => edit(i)} className="text-blue-600 hover:text-blue-800 text-sm px-2 py-1 rounded hover:bg-blue-50">Edit</button>
                      <button onClick={() => deleteAt(i)} className="text-red-600 hover:text-red-800 text-sm px-2 py-1 rounded hover:bg-red-50">Delete</button>
                    </div>
                  </td>
                </tr>
              ))
            ) : (
              <tr><td colSpan={6} className="px-3 py-2 text-center text-muted-foreground">No staff members configured</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="mt-6 flex gap-3">
        <button onClick={openForm} className="inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 bg-primary text-primary-foreground hover:bg-primary/90 h-10 px-4 py-2">+ Add Staff</button>
        <button onClick={save} disabled={isLoading} className="px-4 py-2 text-sm rounded-md bg-secondary text-secondary-foreground hover:bg-secondary/80 disabled:opacity-50">{isLoading ? 'Saving…' : 'Save Staff'}</button>
      </div>

      {showForm && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-background rounded-lg border border-border p-6 w-full max-w-lg mx-4 max-h-[90vh] overflow-y-auto">
            <h3 className="text-lg font-semibold mb-4">{editingIndex !== null ? 'Edit Staff Member' : 'Add New Staff Member'}</h3>
            <div className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium mb-1">Name</label>
                  <input type="text" value={form.name} onChange={(e) => setField('name', e.target.value)} className="w-full px-3 py-2 border border-input rounded-md bg-background" placeholder="Enter staff name" />
                </div>
                <div>
                  <label className="block text-sm font-medium mb-1">Role</label>
                  <input type="text" value={form.role} onChange={(e) => setField('role', e.target.value)} className="w-full px-3 py-2 border border-input rounded-md bg-background" placeholder="Stylist" />
                </div>
              </div>
              <div>
                <label className="block text-sm font-medium mb-1">Working Hours</label>
                <div className="flex items-center gap-2">
                  <input type="time" value={form.workStart} onChange={(e) => setField('workStart', e.target.value)} className="flex-1 px-3 py-2 border border-input rounded-md bg-background" />
                  <span className="text-muted-foreground">to</span>
                  <input type="time" value={form.workEnd} onChange={(e) => setField('workEnd', e.target.value)} className="flex-1 px-3 py-2 border border-input rounded-md bg-background" />
                </div>
              </div>
              <div>
                <label className="block text-sm font-medium mb-1">Break Hours</label>
                <div className="flex items-center gap-2">
                  <input type="time" value={form.breakStart} onChange={(e) => setField('breakStart', e.target.value)} className="flex-1 px-3 py-2 border border-input rounded-md bg-background" />
                  <span className="text-muted-foreground">to</span>
                  <input type="time" value={form.breakEnd} onChange={(e) => setField('breakEnd', e.target.value)} className="flex-1 px-3 py-2 border border-input rounded-md bg-background" />
                </div>
              </div>
              <div>
                <label className="flex items-center gap-2 text-sm font-medium">
                  <input type="checkbox" checked={form.available} onChange={(e) => setField('available', e.target.checked)} className="h-4 w-4 rounded border-input" />
                  Available for bookings
                </label>
              </div>
            </div>
            <div className="flex gap-3 mt-6">
              <button onClick={saveRow} className="flex-1 bg-primary text-primary-foreground hover:bg-primary/90 px-4 py-2 rounded-md text-sm font-medium">{editingIndex !== null ? 'Update Staff' : 'Add Staff'}</button>
              <button onClick={() => setShowForm(false)} className="flex-1 bg-secondary text-secondary-foreground hover:bg-secondary/80 px-4 py-2 rounded-md text-sm font-medium">Cancel</button>
            </div>
          </div>
        </div>
      )}

      {error && <div className="mt-3 text-sm text-red-600">{error}</div>}
      {success && <div className="mt-3 text-sm text-green-600">{success}</div>}
    </div>
  );
}


