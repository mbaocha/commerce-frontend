'use client';

import { useAuth } from '@clerk/nextjs';
import { useEffect, useState } from 'react';

import { loadAssistance } from './actions';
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
  const [assistance, setAssistance] = useState(false);
  useEffect(() => {
    loadAssistance().then(enabled => setAssistance(!!enabled), () => {});
  }, []);
  return (
    <main className="mx-auto max-w-screen-2xl space-y-5 p-3 md:p-6">
      <h1 className="text-2xl font-semibold">{assistance ? 'Conversations' : 'Customer chat'}</h1>
      <Inbox key={generation} user={user} org={org} />
      <details className="space-y-4">
        <summary className="cursor-pointer font-semibold">Administration</summary>
        <StaffAccess assistance={assistance} resetSelf={() => reset(value => value + 1)} />
        {assistance && <Categories />}
        <CustomerIdentity />
      </details>
    </main>
  );
}
