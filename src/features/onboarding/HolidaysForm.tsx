'use client';

import React, { useEffect, useMemo, useState } from 'react';

type Mode = 'onboarding' | 'settings';

export interface HolidayRow { date: string; notes: string; }

interface HolidaysFormProps {
  initialHolidays?: HolidayRow[];
  mode?: Mode;
  onChange?: (rows: HolidayRow[]) => void;
  onSubmit?: (rows: HolidayRow[]) => Promise<void> | void;
}

export default function HolidaysForm(props: HolidaysFormProps) {
  const { initialHolidays, mode = 'settings', onChange, onSubmit } = props;
  const [rows, setRows] = useState<HolidayRow[]>(initialHolidays || []);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [form, setForm] = useState<HolidayRow>({ date: '', notes: '' });

  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (initialHolidays !== undefined) {
        console.log('HolidaysForm: Using initialHolidays prop');
        setRows(initialHolidays);
        return;
      }
      console.log('HolidaysForm: Loading from server...');
      setIsLoading(true);
      setError(null);
      try {
        const mod = await import('@/app/actions/holidays');
        const res = await mod.loadHolidays();
        console.log('HolidaysForm loadHolidays result:', res);
        if (!cancelled) {
          if (res?.success) {
            console.log('HolidaysForm: Setting rows to:', res.data);
            setRows(res.data || []);
          } else {
            console.error('HolidaysForm: Load failed:', res?.error);
            setError(res?.error || 'Failed to load holidays');
            setRows([]); // Ensure rows is set even on error
          }
        }
      } catch (e: any) {
        console.error('HolidaysForm load error:', e);
        if (!cancelled) {
          setError(e?.message || 'Failed to load holidays');
          setRows([]); // Ensure rows is set even on error
        }
      }
      finally { 
        if (!cancelled) {
          console.log('HolidaysForm: Loading complete');
          setIsLoading(false); 
        }
      }
    }
    load();
    return () => { cancelled = true; };
  }, [initialHolidays]);

  const openForm = () => { setForm({ date: '', notes: '' }); setEditingIndex(null); setShowForm(true); };
  const edit = (i: number) => { setEditingIndex(i); setForm(rows[i]); setShowForm(true); };
  const setField = (k: keyof HolidayRow, v: string) => setForm(prev => ({ ...prev, [k]: v }));

  const saveRow = () => {
    const updated = editingIndex !== null ? rows.map((r, i) => (i === editingIndex ? form : r)) : [...rows, form];
    setRows(updated); onChange?.(updated); setShowForm(false); setEditingIndex(null); setForm({ date: '', notes: '' });
  };
  const deleteAt = (i: number) => { const updated = rows.filter((_, idx) => idx !== i); setRows(updated); onChange?.(updated); };

  const save = async () => {
    setIsLoading(true); setError(null); setSuccess(null);
    try {
      if (onSubmit) await onSubmit(rows); else { const mod = await import('@/app/actions/holidays'); await mod.saveHolidays(rows); }
      setSuccess('Holidays saved successfully');
    } catch (e:any) { setError(e?.message || 'Failed to save holidays'); }
    finally { setIsLoading(false); }
  };

  const title = useMemo(() => 'Special Closures & Holidays', []);

  return (
    <div>
      <h3 className="text-lg font-semibold text-foreground mb-4">{title}</h3>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-muted text-muted-foreground">
            <tr className="border-b border-border">
              <th className="text-left font-medium px-3 py-2">Date</th>
              <th className="text-left font-medium px-3 py-2">Notes</th>
              <th className="text-left font-medium px-3 py-2">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {isLoading ? (
              <tr><td colSpan={3} className="px-3 py-2 text-center text-muted-foreground">Loading holidays...</td></tr>
            ) : rows.length > 0 ? (
              rows.map((r, i) => (
                <tr key={`${r.date}-${i}`}>
                  <td className="px-3 py-2 text-card-foreground">{r.date}</td>
                  <td className="px-3 py-2 text-card-foreground">{r.notes}</td>
                  <td className="px-3 py-2">
                    <div className="flex gap-2">
                      <button onClick={() => edit(i)} className="text-blue-600 hover:text-blue-800 text-sm px-2 py-1 rounded hover:bg-blue-50">Edit</button>
                      <button onClick={() => deleteAt(i)} className="text-red-600 hover:text-red-800 text-sm px-2 py-1 rounded hover:bg-red-50">Delete</button>
                    </div>
                  </td>
                </tr>
              ))
            ) : (
              <tr><td colSpan={3} className="px-3 py-2 text-center text-muted-foreground">No holidays configured</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="mt-6 flex gap-3">
        <button onClick={openForm} className="inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 bg-primary text-primary-foreground hover:bg-primary/90 h-10 px-4 py-2">+ Add Holiday</button>
        <button onClick={save} disabled={isLoading} className="px-4 py-2 text-sm rounded-md bg-secondary text-secondary-foreground hover:bg-secondary/80 disabled:opacity-50">{isLoading ? 'Saving…' : 'Save Holidays'}</button>
      </div>

      {showForm && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
          <div className="bg-background rounded-lg border border-border p-6 w-full max-w-md mx-4">
            <h3 className="text-lg font-semibold mb-4">{editingIndex !== null ? 'Edit Holiday' : 'Add New Holiday'}</h3>
            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium mb-1">Date</label>
                <input type="date" value={form.date} onChange={(e) => setField('date', e.target.value)} className="w-full px-3 py-2 border border-input rounded-md bg-background" />
              </div>
              <div>
                <label className="block text-sm font-medium mb-1">Notes</label>
                <textarea value={form.notes} onChange={(e) => setField('notes', e.target.value)} className="w-full px-3 py-2 border border-input rounded-md bg-background" placeholder="Enter holiday description" rows={3} />
              </div>
            </div>
            <div className="flex gap-3 mt-6">
              <button onClick={saveRow} className="flex-1 bg-primary text-primary-foreground hover:bg-primary/90 px-4 py-2 rounded-md text-sm font-medium">{editingIndex !== null ? 'Update Holiday' : 'Add Holiday'}</button>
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


