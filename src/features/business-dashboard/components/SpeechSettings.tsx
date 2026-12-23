'use client';

import { useEffect, useState } from 'react';

import { loadSpeechSettings, saveSpeechSettings } from '@/app/actions/speech';

export default function SpeechSettings() {
  const [settings, setSettings] = useState<Awaited<ReturnType<typeof loadSpeechSettings>>>(null);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');
  useEffect(() => {
    let active = true;
    loadSpeechSettings().then((value) => {
      if (active) {
        setSettings(value);
      }
    }).catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  if (!settings) {
    return null;
  }
  async function update(change: Partial<NonNullable<typeof settings>>) {
    if (!settings || saving) {
      return;
    }
    setStatus('');
    setSaving(true);
    const result = await saveSpeechSettings({ ...settings, ...change }).catch(() => null);
    setSaving(false);
    if (result) {
      setSettings(result);
    }
    setStatus(result ? 'Saved' : 'Could not save. Reload to check current settings.');
  }
  return (
    <section className="space-y-2">
      <h3 className="font-semibold">Voice messages</h3>
      <p>Allow English recordings to be sent for transcription on supported channels once speech is qualified. Customers must confirm transactions in writing or with an approved action.</p>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={settings.incoming} onChange={() => update({ incoming: !settings.incoming })} disabled={saving} />
        Allow incoming voice messages
      </label>
      <h3 className="font-semibold">Customer files</h3>
      <p>Allow customers to attach PDF, PNG or JPEG files in web chat, once file storage is set up. The assistant does not read them yet.</p>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={settings.attachments} onChange={() => update({ attachments: !settings.attachments })} disabled={saving} />
        Allow customer files
      </label>
      <p role="status">{status}</p>
    </section>
  );
}
