'use client';

import { useEffect, useRef, useState } from 'react';

import { loadSpeechSettings, saveSpeechSettings } from '@/app/actions/speech';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';

import WebsiteChat from './WebsiteChat';

type Settings = NonNullable<Awaited<ReturnType<typeof loadSpeechSettings>>>;
type Field = 'incoming' | 'attachments';

const ROWS: { field: Field; title: string; name: string; description: string[] }[] = [
  {
    field: 'incoming',
    title: 'Voice messages',
    name: 'Allow incoming voice messages',
    description: ['Customers can send a voice recording instead of typing, where voice is available. Recordings are in English. Bookings and payments still need a written or on-screen confirmation.'],
  },
  {
    field: 'attachments',
    title: 'Customer files',
    name: 'Allow customer files',
    description: [
      'Customers can attach PDFs and PNG or JPEG images, up to 5 MB each, in your website chat, where file sharing is available.',
      'Ask customers to type anything essential. The assistant may not be able to read every file.',
    ],
  },
];

export default function SpeechSettings() {
  const [settings, setSettings] = useState<Settings | 'loading' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<Partial<Record<Field, string>>>({});
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    loadSpeechSettings().catch(() => null).then((value) => {
      if (active) {
        setSettings(value ?? 'failed');
      }
    });
    return () => {
      active = false;
    };
  }, [attempt]);

  async function toggle(current: Settings, field: Field) {
    if (saving) {
      return;
    }
    setSaving(true);
    setStatus(previous => ({ ...previous, [field]: 'Saving…' }));
    const saved = await saveSpeechSettings({ ...current, [field]: !current[field] }).catch(() => null);
    if (!mounted.current) {
      return;
    }
    // After a failed save, show what is actually stored rather than what was asked for.
    const stored = saved ?? await loadSpeechSettings().catch(() => null);
    if (!mounted.current) {
      return;
    }
    setSettings(stored ?? 'failed');
    setStatus(previous => ({ ...previous, [field]: saved ? 'Saved' : 'Not saved. Try again.' }));
    setSaving(false);
  }

  function retry() {
    setStatus({});
    setSettings('loading');
    setAttempt(value => value + 1);
  }

  return (
    <section className="space-y-6">
      <div>
        <h3 className="text-lg font-semibold text-foreground">Customer Messages</h3>
        <p className="mt-1 text-sm text-muted-foreground">Set up chat on your website and choose what customers can send you.</p>
      </div>
      <WebsiteChat />
      {settings === 'loading' && <p className="py-8 text-center text-muted-foreground">Loading...</p>}
      {settings === 'failed' && (
        <div className="space-y-3 rounded-lg border border-border bg-card p-4">
          <p role="status" className="text-sm text-foreground">We couldn&apos;t load these settings. You may need owner access.</p>
          <Button type="button" variant="outline" className="h-11" onClick={retry}>Try again</Button>
        </div>
      )}
      {typeof settings === 'object' && (
        <div className="divide-y divide-border rounded-lg border border-border bg-card shadow-sm">
          {ROWS.map(({ field, title, name, description }) => (
            <div key={field} className="flex items-start justify-between gap-4 p-4">
              <div className="min-w-0 space-y-1">
                <h4 className="text-sm font-medium text-foreground">{title}</h4>
                <div id={`customer-messages-${field}`} className="space-y-1 text-sm text-muted-foreground">
                  {description.map(text => <p key={text}>{text}</p>)}
                </div>
                <p role="status" className="min-h-4 text-xs text-muted-foreground">{status[field]}</p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <span aria-hidden="true" className="w-6 text-right text-xs text-muted-foreground">{settings[field] ? 'On' : 'Off'}</span>
                <Switch
                  aria-label={name}
                  aria-describedby={`customer-messages-${field}`}
                  checked={settings[field]}
                  onCheckedChange={() => toggle(settings, field)}
                  disabled={saving}
                  // The pseudo-element widens the pointer target to 44px without enlarging the control.
                  className="relative after:absolute after:-inset-x-1.5 after:-inset-y-3.5 motion-reduce:transition-none motion-reduce:[&>span]:transition-none"
                />
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
