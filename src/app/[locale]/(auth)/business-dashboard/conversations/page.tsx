'use client';

import { useAuth } from '@clerk/nextjs';
import { useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

import { configureChat, loadAssistance } from './actions';
import Categories from './Categories';
import CustomerIdentity from './CustomerIdentity';
import Inbox from './Inbox';
import StaffAccess from './StaffAccess';

export default function Conversations() {
  const { isLoaded, userId, orgId } = useAuth();
  return isLoaded && userId && orgId ? <Workspace key={JSON.stringify([userId, orgId])} user={userId} org={orgId} /> : <p role="status">Select an organization to view conversations.</p>;
}

function Workspace({ user, org }: { user: string;org: string }) {
  const [generation, reset] = useState(0);
  const [origin, setOrigin] = useState('');
  const [site, setSite] = useState<Awaited<ReturnType<typeof configureChat>>>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [assistance, setAssistance] = useState(false);
  useEffect(() => {
    loadAssistance().then(enabled => setAssistance(!!enabled), () => {});
  }, []);
  async function update(action: 'preview' | 'verify' | 'disable') {
    if (busy) {
      return;
    }
    setBusy(true);
    try {
      const result = await configureChat(action === 'preview'
        ? { action, origin }
        : { action, origin, installation: site!.installation, revision: site!.revision });
      setSite(result);
      setStatus(result
        ? (result.enabled ? 'Verified and active' : 'Inactive. Preview does not activate chat.')
        : 'Unable to confirm installation. Check administrator access, site settings and the published files.');
    } catch {
      setSite(null);
      setStatus('Status unknown. Load the site again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="mx-auto max-w-screen-2xl space-y-5 p-3 md:p-6">
      <h1 className="text-2xl font-semibold">{assistance ? 'Conversations' : 'Customer chat'}</h1>
      <Inbox key={generation} user={user} org={org} />
      <details className="space-y-4">
        <summary className="cursor-pointer font-semibold">Administration</summary>
        <StaffAccess assistance={assistance} resetSelf={() => reset(value => value + 1)} />
        {assistance && <Categories />}
        <CustomerIdentity />
        <section className="space-y-4 rounded-xl border p-5">
          <h2 className="font-semibold">Customer chat installation</h2>
          <label htmlFor="site">Website origin</label>
          <Input
            id="site"
            disabled={busy}
            placeholder="https://www.example.org"
            value={origin}
            onChange={(event) => {
              setOrigin(event.target.value);
              setSite(null);
              setStatus('');
            }}
          />
          <Button disabled={busy || !origin} onClick={() => update('preview')}>Load preview</Button>
          <p role="status">{status}</p>
          {site && (site.enabled
            ? <Button disabled={busy} onClick={() => update('disable')}>Disable chat and revoke access</Button>
            : (
                <div className="space-y-3 break-all">
                  <p>Publish this text at /.well-known/dialogcart-chat.txt</p>
                  <code>
                    {site.installation}
                    :
                    {site.revision}
                  </code>
                  <p>Add this script to your homepage and every page with chat.</p>
                  <code>{`<script defer src="${site.service}/dialogcart-chat.js" data-installation="${site.installation}" data-revision="${site.revision}"></script>`}</code>
                  <Button disabled={busy} onClick={() => update('verify')}>Verify and activate</Button>
                </div>
              ))}
        </section>
      </details>
    </main>
  );
}
