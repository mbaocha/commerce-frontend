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
  async function toggle() {
    if (!settings || saving) {
      return;
    }
    setSaving(true);
    const result = await saveSpeechSettings({ ...settings, incoming: !settings.incoming }).catch(() => null);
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
        <input type="checkbox" checked={settings.incoming} onChange={toggle} disabled={saving} />
        Allow incoming voice messages
      </label>
      <p role="status">{status}</p>
    </section>
  );
}
