'use client';

import { useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import type { WorkInput } from '@/services/chatOperators';

import { handleEnquiry } from './actions';

type Page = NonNullable<NonNullable<Awaited<ReturnType<typeof handleEnquiry>>>['page']>;
type Row = Page['rows'][number];
type Mutation = Exclude<WorkInput, { action: 'queue' | 'next' }>;
type Choice = { action: 'claim' | 'resolve' } | { action: 'reply';text: string } | { action: 'assign';recipient: string } | { action: 'reclassify';category: string;reason: 'routing' | 'retired' | 'coverage' };

export default function Enquiries({ user, org }: { user: string;org: string }) {
  const [page, setPage] = useState<Page>();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!page?.rows.length) {
      return;
    }
    function update() {
      if (!document.hidden) {
        setNow(Date.now());
      }
    }
    update();
    const timer = setInterval(update, 15000);
    document.addEventListener('visibilitychange', update);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, [page]);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Mutation>();
  const [status, setStatus] = useState('');
  const open = { user, org, action: 'queue' as const };
  async function run(cmd: WorkInput) {
    if (busy) {
      return;
    }
    setBusy(true);
    setStatus('');
    setPage(undefined);
    try {
      let result = await handleEnquiry(cmd);
      if (cmd.action !== 'queue' && cmd.action !== 'next') {
        if (!result || result.page) {
          throw new Error('Unknown action outcome');
        }
        setPending(undefined);
        setStatus('Action saved.');
        result = await handleEnquiry(open).catch(() => null);
      }
      if (result?.page) {
        setPage(result.page);
      } else {
        setStatus(s => `${s} Unable to load enquiries. Check access and refresh.`);
      }
    } catch {
      if (cmd.action !== 'queue' && cmd.action !== 'next') {
        setPending(cmd);
        setStatus('Outcome unknown. Your action may already be saved. Retry only this action to check.');
      } else {
        setStatus('Unable to load enquiries. Check access and refresh.');
      }
    } finally {
      setBusy(false);
    }
  }
  const last = page?.rows.at(-1);
  function act(row: Row, choice: Choice) {
    if (!page) {
      return;
    }
    const { conversation, enquiry, revision, seen, version } = row;
    void run({ user, org, grant: page.grant, catalogue: page.catalogue, conversation, enquiry, revision, seen, version, retry: crypto.randomUUID(), ...choice });
  }
  return (
    <section className="space-y-3 rounded-xl border p-4" aria-label="Enquiries">
      <h2 className="font-semibold">Enquiries</h2>
      <p className="text-sm">Local test only. Use synthetic questions and replies.</p>
      {pending ? <Button disabled={busy} onClick={() => run(pending)}>Retry same action</Button> : <Button disabled={busy} onClick={() => run(open)}>{page ? 'Refresh enquiries' : 'Load enquiries'}</Button>}
      <p role="status">{busy ? 'Checking…' : status}</p>
      {page && !page.rows.length && <p>No open enquiries available to you.</p>}
      {page?.rows.map(row => (
        <article className="space-y-3 rounded-lg border p-3" key={row.enquiry}>
          <p className="break-words text-sm">
            {row.label}
            {' '}
            ·
            {' '}
            {row.mine ? 'Assigned to you' : row.assigned ? 'Assigned' : 'Unassigned'}
            {' '}
            · Open for
            {' '}
            {Math.max(0, Math.floor((now - row.stamp / 1000) / 60000))}
            {' '}
            min
          </p>
          <blockquote className="whitespace-pre-wrap break-words">{row.question}</blockquote>
          {row.claimable && <Button onClick={() => act(row, { action: 'claim' })}>Claim enquiry</Button>}
          {row.mine && (
            <>
              {row.receipt && (
                <p>
                  Your reply was saved as message
                  {' '}
                  {row.receipt}
                  .
                </p>
              )}
              <form
                className="space-y-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  const text = String(new FormData(e.currentTarget).get('reply') ?? '');
                  if (!text.trim() || new TextEncoder().encode(text).length > 4096) {
                    setStatus('Enter a reply of up to 4,096 bytes.');
                    return;
                  }
                  act(row, { action: 'reply', text });
                }}
              >
                <textarea name="reply" aria-label="Reply to customer" required maxLength={4096} className="block w-full rounded-md border p-2" />
                <Button type="submit">Send reply</Button>
              </form>
              <Button variant="outline" onClick={() => act(row, { action: 'resolve' })}>Resolve enquiry</Button>
            </>
          )}
          {row.withheld && <p className="text-sm">Some choices are hidden. Ask an administrator to check missing or duplicate team names.</p>}
          {row.recipients.length > 0 && (
            <form
              className="flex flex-wrap gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                act(row, { action: 'assign', recipient: String(new FormData(e.currentTarget).get('recipient')) });
              }}
            >
              <select className="max-w-full" aria-label="Eligible responder" name="recipient" required defaultValue="">
                <option disabled value="">Choose responder</option>
                {row.recipients.map(r => <option key={r.revision} value={r.revision}>{r.name}</option>)}
              </select>
              <Button type="submit" variant="outline">{row.assigned ? 'Reassign' : 'Assign'}</Button>
            </form>
          )}
          {page.categories.some(c => c.id !== row.category) && (
            <form
              className="flex flex-wrap gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                const form = new FormData(e.currentTarget);
                const reason = form.get('reason');
                if (reason === 'routing' || reason === 'retired' || reason === 'coverage') {
                  act(row, { action: 'reclassify', reason, category: String(form.get('category')) });
                }
              }}
            >
              <select className="max-w-full" aria-label="New category" name="category" required defaultValue="">
                <option disabled value="">Choose category</option>
                {page.categories.filter(c => c.id !== row.category).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
              <select aria-label="Reason" name="reason" required defaultValue="">
                <option disabled value="">Reason</option>
                <option value="routing">Routing correction</option>
                <option value="retired">Retired category</option>
                <option value="coverage">Staff coverage</option>
              </select>
              <Button type="submit" variant="outline">Reclassify and unassign</Button>
            </form>
          )}
        </article>
      ))}
      {page?.more && last && <Button disabled={busy} onClick={() => run({ action: 'next', org, user, grant: page.grant, catalogue: page.catalogue, stamp: last.stamp, cursor: last.enquiry })}>Next enquiries</Button>}
    </section>
  );
}
