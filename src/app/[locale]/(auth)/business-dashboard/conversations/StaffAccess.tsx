'use client';

import { useParams } from 'next/navigation';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import type { Change } from '@/services/chatOperators';
import { getI18nPath } from '@/utils/Helpers';

import { loadStaff, saveStaff } from './actions';

const labels = { reply: 'Reply', triage: 'Triage', history: 'Wider history', reassign: 'Reassign', customer_identity: 'Customer identity', documents: 'Booking documents' };
const none = { reply: false, triage: false, history: false, reassign: false, customer_identity: false, documents: false };
type Row = NonNullable<Awaited<ReturnType<typeof loadStaff>>>[number];
export default function StaffAccess({ assistance, resetSelf }: { assistance: boolean; resetSelf: () => void }) {
  const { locale } = useParams<{ locale: string }>();
  const [rows, setRows] = useState<Row[]>();
  const [status, setStatus] = useState('');
  const [editing, setEditing] = useState<string>();
  const [busy, setBusy] = useState(false);
  async function refresh(command?: Change) {
    if (busy) {
      return;
    }
    setBusy(true);
    setEditing(undefined);
    setStatus(command ? 'Checking changes…' : 'Checking membership…');
    try {
      if (command && command.actor === command.user) {
        resetSelf();
      }
      const saved = command ? await saveStaff(command) : null;
      const latest = await loadStaff();
      setRows(latest ?? undefined);
      const updated = latest?.find(row => row.user === command?.user && row.orgId === command?.orgId);
      if (!latest) {
        setStatus('Access unavailable. Check your administrator role and refresh.');
      } else if (!command) {
        setStatus('Membership refreshed.');
      } else if (saved && (updated?.revision === saved || (!updated && !Object.values(command.rights).some(Boolean) && latest[0]?.orgId === command.orgId))) {
        setStatus('Permissions saved.');
      } else {
        setStatus('Change unconfirmed. Check current permissions before trying again.');
      }
    } catch {
      setRows(undefined);
      setStatus('Status unknown. Refresh before making changes.');
    } finally {
      if (command && command.actor === command.user) {
        resetSelf();
      }
      setBusy(false);
    }
  }
  return (
    <section className="space-y-4 rounded-xl border p-5" aria-labelledby="staff-title">
      <h2 id="staff-title" className="font-semibold">Staff access</h2>
      <p className="text-sm">
        {assistance
          ? 'Administrators can grant conversation permissions after a member accepts an invitation. Scheduling access alone grants none.'
          : 'Conversation assistance is off. You can grant customer identity and booking documents, or revoke access. Revoke all also removes those two, so grant them again if they are still needed.'}
        {' '}
        Saving permissions turns off email alerts for that member.
      </p>
      <Button disabled={busy} onClick={() => refresh()}>{rows ? 'Refresh members' : 'Load members'}</Button>
      <p role="status">{status}</p>
      {rows && (
        <>
          <p className="text-sm">
            Revoke conversation access before removing a member.
            {' '}
            <a className="underline" href={getI18nPath('/dashboard/organization-profile/organization-members', locale)}>Manage members and invitations</a>
            . Refresh when you return.
          </p>
          {rows.map(({ name, active, ...row }) => (
            <fieldset disabled={busy || (!!editing && editing !== row.user)} key={row.user} className="space-y-3 border-t pt-2" style={{ overflowWrap: 'anywhere' }}>
              <legend className="font-medium">
                {name}
                {' '}
                ·
                {' '}
                {row.user}
              </legend>
              <p className="text-sm">{active ? 'Current member' : 'Membership ended or changed. These permissions are inactive. Revoke to clear them.'}</p>
              <div className="flex flex-wrap gap-3">
                {(Object.keys(labels) as (keyof Change['rights'])[]).filter(key => assistance || key === 'customer_identity' || key === 'documents').map(key => (
                  <label key={key}>
                    <input
                      type="checkbox"
                      disabled={!active}
                      checked={row.rights[key]}
                      onChange={(event) => {
                        setEditing(row.user);
                        setStatus('Unsaved changes. Save permissions or refresh to discard.');
                        setRows(rows.map(item => item.user === row.user ? { ...item, rights: { ...item.rights, [key]: event.target.checked } } : item));
                      }}
                    />
                    {' '}
                    {labels[key]}
                  </label>
                ))}
              </div>
              <div className="flex flex-wrap gap-2">
                {active && <Button disabled={!editing} onClick={() => refresh(row)}>Save permissions</Button>}
                {row.revision && !editing && Object.values(row.rights).some(Boolean) && <Button variant="outline" onClick={() => refresh({ ...row, rights: none })}>Revoke all</Button>}
              </div>
            </fieldset>
          ))}
        </>
      )}
    </section>
  );
}
