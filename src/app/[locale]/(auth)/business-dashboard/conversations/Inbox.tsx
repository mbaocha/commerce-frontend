'use client';

import { useEffect, useRef, useState } from 'react';

import { ChatBody } from '@/components/ChatBody';
import { ReplyContext } from '@/components/ReplyContext';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { VoiceTranscript } from '@/components/VoiceTranscript';
import type { Entry, InboxInput, StaffControl, Summary } from '@/services/chatInbox';

import { browseInbox, chatAlerts, loadAssistance } from './actions';
import Enquiries, { type WorkPanel } from './Enquiries';
import VoiceDraft, { type VoiceHost } from './VoiceDraft';

const authors = { ai: 'DialogCart assistant', visitor: 'Visitor', customer: 'Customer', staff: 'Staff', system: 'System' };
// ADR-011 review codes. `clear` is never sent, so an absent code shows nothing.
export function reviewLabel(row: Summary) {
  switch (row.attention?.review) {
    case 'action': return 'Booking action needs staff';
    // ADR-012 D03: 'human' is retired and never emitted; a legacy value fails safe as unknown.
    case 'human':
    case 'unknown': return 'AI can\'t resume this chat right now';
    default: return '';
  }
}

export function reviewDetail(row: Summary) {
  switch (row.attention?.review) {
    case 'action': return 'AI can help with other questions. The booking action stays with your team until it is resolved.';
    case 'human':
    case 'unknown': return 'Review status couldn’t be confirmed, so your team keeps this chat.';
    default: return '';
  }
}

function issues(row: Summary) {
  const alerts = row.attention?.alerts;
  return [alerts?.failed && 'Email failed', alerts?.unknown && 'Email outcome unknown', alerts?.pending && 'Email delivery unconfirmed', alerts?.skipped && 'Email not sent'].filter(Boolean);
}
const title = (row: Summary) => `Chat ${row.conversation.slice(0, 8)}`;
// Active and Closed are server listings so pages stay full. Other filters apply to loaded chats.
function listed(filter: string) {
  return filter === 'Active' ? { listing: 'open' as const } : filter === 'Closed' ? { listing: 'closed' as const } : {};
}
function time(stamp: number) {
  return new Date(stamp / 1000).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
}

export default function Inbox({ user, org, voiceHost }: { voiceHost?: VoiceHost; user: string;org: string }) {
  const lock = useRef<string | null>(null);
  const panel = useRef<WorkPanel>(null);
  const [staleEnquiries, setStaleEnquiries] = useState(false);
  const [working, setWorking] = useState(false);
  const trial = process.env.NODE_ENV !== 'production';
  const [assistance, setAssistance] = useState(false);
  useEffect(() => {
    loadAssistance().then(enabled => setAssistance(!!enabled), () => {});
  }, []);
  const [filter, setFilter] = useState('All');
  const [withheld, setWithheld] = useState(false);
  const [recipients, setRecipients] = useState<{ name: string; revision: string }[]>([]);
  const transcript = useRef<HTMLOListElement>(null);
  const [rows, setRows] = useState<Summary[]>([]);
  const [grant, setGrant] = useState('');
  const [triage, setTriage] = useState(false);
  const [reply, setReply] = useState(false);
  const [control, setControl] = useState<'ai' | 'waiting' | 'joined' | 'mine'>();
  const [takeoverOff, setTakeoverOff] = useState(false);
  const [returnOff, setReturnOff] = useState(false);
  const [uncertain, setUncertain] = useState<StaffControl>();
  const [more, setMore] = useState(false);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Summary>();
  const [entries, setEntries] = useState<Entry[]>([]);
  const [older, setOlder] = useState(false);
  const [status, setStatus] = useState('Open the inbox to check your history access.');
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now);
  const waiting = rows.some(row => row.since);
  useEffect(() => {
    if (!waiting) {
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
  }, [waiting]);
  const heading = useRef<HTMLHeadingElement>(null);
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (selected) {
      heading.current?.focus();
    } else if (grant) {
      search.current?.focus();
    }
  }, [selected, grant]);
  useEffect(() => {
    const list = transcript.current;
    if (!list || older) {
      return;
    }
    let following = true;
    function align() {
      if (list && following) {
        list.scrollTop = list.scrollHeight;
      }
    }
    const track = () => {
      following = list.scrollHeight - list.scrollTop - list.clientHeight <= 2;
    };
    align();
    const observer = new ResizeObserver(align);
    observer.observe(list);
    for (const row of Array.from(list.children)) {
      observer.observe(row);
    }
    list.addEventListener('scroll', track);
    return () => {
      observer.disconnect();
      list.removeEventListener('scroll', track);
    };
  }, [entries, older]);
  const counted = rows.some(row => row.attention);
  const filters = ['All', 'Active', ...(counted ? ['Enquiries', 'Reviews', 'Email issues'] : []), 'Takeover', ...(rows.some(row => row.control) ? ['Mine'] : []), 'Closed'];
  const matches = rows.filter(row => (`${title(row)} ${row.preview}`).toLowerCase().includes(query.trim().toLowerCase()));
  function subset(name: string) {
    switch (name) {
      case 'Active': return matches.filter(row => !row.archive?.closed);
      case 'Closed': return matches.filter(row => row.archive?.closed);
      case 'Email issues': return matches.filter(row => issues(row).length);
      case 'Reviews': return matches.filter(row => row.attention?.review);
      case 'Enquiries': return matches.filter(row => row.attention?.open);
      case 'Takeover': return matches.filter(row => row.owner === 'human');
      case 'Mine': return matches.filter(row => row.control === 'mine');
      default: return matches;
    }
  }
  const visible = subset(filter);
  function back() {
    if (panel.current && !panel.current.leave()) {
      return false;
    }
    setSelected(undefined);
    setEntries([]);
    return true;
  }
  const [alerts, setAlerts] = useState<Awaited<ReturnType<typeof chatAlerts>>>();
  const [notice, setNotice] = useState('');
  function clearAccess() {
    setGrant('');
    setFilter('All');
    setRecipients([]);
    setWithheld(false);
    setControl(undefined);
    setTakeoverOff(false);
    setReturnOff(false);
    setReply(false);
    setRows([]);
    setStaleEnquiries(false);
    setSelected(undefined);
    setEntries([]);
    setQuery('');
    setAlerts(null);
    setNotice('');
  }
  async function preferences(save: boolean) {
    if (busy || working || (panel.current && !panel.current.leave())) {
      return;
    }
    setBusy(true);
    try {
      const result = await chatAlerts(save && alerts
        ? { user, org, ...alerts, enabled: !alerts.enabled }
        : { user, org });
      if (!result || (grant && result.grant !== grant)) {
        throw new Error('Check access');
      }
      setAlerts(result);
      setNotice(result.enabled ? 'Email preference on. Delivery is not active yet.' : 'Email preference off.');
    } catch {
      clearAccess();
      setStatus('Reopen the inbox to check access.');
      setNotice('Unable to confirm preferences. Check reply or triage access and reload settings.');
    } finally {
      setBusy(false);
    }
  }
  async function load(cmd: InboxInput, row?: Summary, tab?: string) {
    if (busy || working || (panel.current && !panel.current.leave())) {
      return;
    }
    setBusy(true);
    setStatus('Checking access…');
    const changing = cmd.action === 'transfer' || cmd.action === 'claim' || cmd.action === 'takeover' || cmd.action === 'return' || cmd.action === 'reply';
    try {
      const page = await browseInbox(cmd);
      if (!page) {
        throw new Error('Inbox unavailable');
      }
      const { result } = page;
      setTriage(page.triage);
      setReply(page.reply);
      if (alerts && alerts.grant !== page.grant) {
        clearAccess();
      }
      setGrant(page.grant);
      if (changing && 'blocked' in result) {
        setUncertain(undefined);
        setStatus(control === 'mine' && page.reply ? 'AI can’t resume this chat right now. You can keep messaging here.' : 'AI can’t resume this chat right now. The team remains in control.');
      } else if (changing && 'ordinal' in result) {
        setUncertain(undefined);
        clearAccess();
        const fresh = await browseInbox({ action: 'open', user, org });
        if (!fresh || fresh.grant !== cmd.grant || !('rows' in fresh.result)) {
          setStatus('Action saved. Reopen the inbox to check current status.');
          return;
        }
        setGrant(fresh.grant);
        setRows(fresh.result.rows);
        setMore(fresh.result.more);
        setStatus('Action saved. Select a conversation to see the update.');
      } else if ('rows' in result) {
        setUncertain(undefined);
        if (cmd.action === 'open') {
          setStaleEnquiries(false);
          setFilter(tab ?? (cmd.listing === 'open' ? 'Active' : cmd.listing === 'closed' ? 'Closed' : 'All'));
          setSelected(undefined);
          setEntries([]);
          setQuery('');
        }
        setRows(cmd.action === 'open' ? result.rows : [...rows, ...result.rows.filter(item => !rows.some(prev => prev.conversation === item.conversation))]);
        setMore(result.more);
        setStatus(result.rows.length ? 'Inbox updated.' : 'No more conversations.');
      } else if ('messages' in result && cmd.action === 'detail' && row) {
        setControl(result.control);
        setTakeoverOff(result.takeover === false);
        setReturnOff(result.return === false);
        setRecipients(result.recipients);
        setWithheld(result.withheld);
        setSelected({ ...row, owner: result.owner, archive: result.archive });
        setEntries(cmd.after ? [...entries, ...result.messages] : result.messages);
        setOlder(result.more);
        setStatus(result.more ? 'More messages available.' : 'Showing the latest loaded message.');
      } else if ('closed' in result && cmd.action === 'archive' && row) {
        const fresh = await browseInbox({ action: 'detail', user, org, grant, conversation: cmd.conversation, revision: cmd.revision, after: 0 });
        if (!fresh || fresh.grant !== grant || !('messages' in fresh.result) || !fresh.result.archive) {
          throw new Error('Refresh unavailable');
        }
        const detailPage = fresh.result;
        const updated = { ...row, owner: detailPage.owner, archive: detailPage.archive };
        setTriage(fresh.triage);
        setControl(detailPage.control);
        setTakeoverOff(detailPage.takeover === false);
        setReturnOff(detailPage.return === false);
        setRecipients(detailPage.recipients);
        setWithheld(detailPage.withheld);
        setSelected(updated);
        setRows(previous => previous.map(item => item.conversation === row.conversation ? updated : item));
        setEntries(detailPage.messages);
        setOlder(detailPage.more);
        setStatus(fresh.result.archive.closed ? 'Conversation closed. Outstanding work stays open.' : 'Conversation open.');
      } else if ('read' in result) {
        const latest = await browseInbox({ action: 'open', user, org, ...listed(filter) });
        if (!latest || latest.grant !== grant || !('rows' in latest.result)) {
          throw new Error('Inbox unavailable');
        }
        setRows(latest.result.rows);
        setStaleEnquiries(false);
        setGrant(latest.grant);
        setMore(latest.result.more);
        setQuery('');
        back();
        setStatus('Read progress saved. Inbox refreshed.');
      } else {
        throw new Error('Inbox unavailable');
      }
    } catch {
      clearAccess();
      if (changing) {
        setUncertain(cmd);
        setStatus('Access or outcome unknown. Retry the same action or reopen the inbox to review.');
      } else {
        setStatus('Unable to confirm access or changes. Reopen the inbox to check current status.');
      }
    } finally {
      setBusy(false);
    }
  }
  function detail(row: Summary, after = 0) {
    return load({ action: 'detail', user, org, grant, after, revision: row.revision, conversation: row.conversation }, row);
  }
  const end = entries.at(-1);
  function act(action: 'transfer' | 'claim' | 'takeover' | 'reply' | 'return', text?: string) {
    if (!selected || !end || older || busy) {
      return;
    }
    const base = { user, org, grant, conversation: selected.conversation, revision: selected.revision, seen: end.ordinal, retry: crypto.randomUUID() };
    if (action === 'transfer' && text) {
      void load({ ...base, action, recipient: text });
    } else if (action === 'reply') {
      if (!text?.trim() || new TextEncoder().encode(text).length > 4096) {
        setStatus('Enter a reply of up to 4,096 bytes.');
        return;
      }
      void load({ ...base, action, text });
    } else if (action !== 'transfer') {
      void load({ ...base, action });
    }
  }
  const last = rows.at(-1);
  return (
    <div className={assistance ? 'grid min-w-0 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_22rem]' : ''}>
      <fieldset disabled={working} className="min-w-0">
        <section aria-label="Staff inbox" className="space-y-3">
          {assistance && (
            <div className="flex flex-wrap items-center gap-3">
              {uncertain && <Button disabled={busy} onClick={() => load(uncertain)}>Retry same action</Button>}
              <Button disabled={busy} onClick={() => load({ action: 'open', user, org })}>{grant ? 'Refresh inbox' : 'Open inbox'}</Button>
              <p role="status" className="text-sm text-slate-700">{status}</p>
              {grant && staleEnquiries && <p role="status" className="text-sm text-amber-950">Showing an earlier inbox snapshot. Refresh the inbox for current enquiry counts and messages.</p>}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="outline" disabled={busy} onClick={() => preferences(false)}>Load email settings</Button>
            {alerts && (assistance || alerts.enabled) && <Button disabled={busy} onClick={() => preferences(true)}>{alerts.enabled ? 'Turn off email alerts' : 'Opt in to email alerts'}</Button>}
            <p role="status">{notice}</p>
          </div>
          {assistance && grant && (
            <div className="grid overflow-hidden rounded-xl border bg-slate-50 text-slate-950 md:grid-cols-[20rem_minmax(0,1fr)]">
              <div className={selected ? 'hidden min-w-0 border-r md:block' : 'min-w-0 border-r'}>
                <div className="space-y-2 bg-slate-100 p-3">
                  <h2 className="font-semibold">
                    Conversations ·
                    {' '}
                    {rows.length}
                    {' '}
                    loaded
                  </h2>
                  {(rows.some(row => row.archive) || 'listing' in listed(filter)) && (
                    <fieldset className="flex flex-wrap gap-1 text-xs">
                      <legend className="sr-only">Filter loaded chats</legend>
                      {filters.map(name => (
                        <label key={name} className="cursor-pointer">
                          <input
                            type="radio"
                            className="peer sr-only"
                            name="threadFilter"
                            value={name}
                            checked={filter === name}
                            disabled={busy}
                            onChange={() => {
                              if (!back()) {
                                return;
                              }
                              if ('listing' in listed(name) || 'listing' in listed(filter)) {
                                void load({ action: 'open', user, org, ...listed(name) }, undefined, name);
                              } else {
                                setFilter(name);
                              }
                            }}
                          />
                          <span className="block rounded-full bg-white p-2 peer-checked:bg-slate-900 peer-checked:text-white peer-focus-visible:ring">
                            {name}
                            {' '}
                            {name === 'Enquiries' && staleEnquiries ? null : subset(name).length}
                          </span>
                        </label>
                      ))}
                    </fieldset>
                  )}
                  {counted && <p className="text-xs text-slate-700">Counts show matching loaded chats. Email status is separate from chat and read receipts. Use Enquiries to check current assignments and reply.</p>}
                  <Input ref={search} aria-label="Search loaded chats" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search loaded chats and previews" className="bg-white" />
                </div>
                <div className="max-h-[60vh] overflow-auto">
                  {visible.map(row => (
                    <button type="button" disabled={busy} key={row.conversation} aria-pressed={selected?.conversation === row.conversation} onClick={() => detail(row)} className="block w-full border-t bg-white p-3 text-left text-sm hover:bg-blue-50 focus-visible:outline-offset-[-3px] aria-pressed:bg-blue-50">
                      <span className="flex flex-wrap items-center justify-between gap-1">
                        <strong>{title(row)}</strong>
                        <span className="text-xs">{time(row.stamp)}</span>
                      </span>
                      <span className="block truncate">
                        {authors[row.kind]}
                        :
                        {' '}
                        {row.preview}
                      </span>
                      <span className="rounded bg-slate-100 px-1 text-xs">{row.owner === 'ai' ? 'AI' : row.control === 'mine' ? 'Assigned to you' : row.control === 'waiting' ? row.since ? `Waiting · Open for ${Math.max(0, Math.floor((now - row.since / 1000) / 60000))} min` : 'Waiting' : 'Human'}</span>
                      {row.archive?.closed && <span className="ml-2 text-xs">Closed</span>}
                      {reviewLabel(row) && <span className="mt-2 block w-fit rounded-md bg-rose-100 px-2 py-1 text-xs font-semibold text-rose-950">{reviewLabel(row)}</span>}
                      {!staleEnquiries && row.attention && row.attention.open > 0 && (
                        <span className="mt-2 block w-fit rounded-md bg-amber-100 px-2 py-1 text-xs font-semibold text-amber-950">
                          {row.attention.open}
                          {row.attention.open === 1 ? ' open enquiry' : ' open enquiries'}
                          {' · '}
                          {row.attention.unassigned}
                          {' unassigned'}
                        </span>
                      )}
                      {issues(row).length > 0 && (
                        <span className="mt-2 block w-fit rounded-md bg-rose-50 px-2 py-1 text-xs font-semibold text-rose-950">
                          {issues(row).join(' · ')}
                        </span>
                      )}
                      {row.unread && <strong className="ml-2 text-xs text-blue-700">● Unread</strong>}
                    </button>
                  ))}
                  {!visible.length && <p className="p-4">{query ? 'No matches in loaded chats.' : 'No conversations to show.'}</p>}
                  {more && last && <Button disabled={busy} variant="outline" onClick={() => load({ action: 'next', user, org, grant, before: last.stamp, cursor: last.conversation, ...listed(filter) })}>Load more chats</Button>}
                </div>
              </div>
              {selected && end
                ? (
                    <article className="min-w-0">
                      <header className="flex flex-wrap items-center justify-between gap-2 border-b p-3">
                        <div>
                          <h2 tabIndex={-1} ref={heading} className="font-semibold">{title(selected)}</h2>
                          <p className="text-sm">
                            {selected.owner === 'ai' ? 'AI-managed' : 'Human control'}
                            {' '}
                            ·
                            {' '}
                            {selected.archive?.closed ? 'Closed' : control === 'mine' ? 'Assigned to you' : control === 'waiting' ? 'Waiting for a team member' : control === 'joined' ? 'Assigned to team member' : 'Monitoring'}
                          </p>
                          {reviewLabel(selected) && (
                            <p className="max-w-sm text-sm text-rose-950">
                              <strong>{reviewLabel(selected)}</strong>
                              {' '}
                              ·
                              {' '}
                              {reviewDetail(selected)}
                              {' '}
                              Refresh inbox for the latest status.
                            </p>
                          )}
                          <small>
                            Latest loaded message ·
                            {' '}
                            {time(end.stamp)}
                          </small>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          {assistance && <Button variant="outline" disabled={busy} onClick={() => panel.current?.show(selected.conversation)}>View chat enquiries</Button>}
                          <Button variant="outline" disabled={busy} onClick={back}>Back to list</Button>
                        </div>
                      </header>
                      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- keyboard scrolling for the bounded transcript */}
                      <ol ref={transcript} aria-label="Conversation messages" tabIndex={0} className="max-h-[32vh] space-y-3 overflow-auto p-3 [overflow-anchor:none]">
                        {entries.map((entry) => {
                          const incoming = entry.kind === 'visitor' || entry.kind === 'customer';
                          return (
                            <li className={incoming ? '' : 'text-right'} key={entry.ordinal}>
                              <div className="mb-1 text-xs">
                                <strong>{authors[entry.kind]}</strong>
                                {' '}
                                {time(entry.stamp)}
                              </div>
                              {entry.question && <ReplyContext question={entry.question} />}
                              {entry.voice && <VoiceTranscript voice={entry.voice} locator={grant && !busy && !working && !uncertain ? { user, org, grant, conversation: selected.conversation, revision: selected.revision, ordinal: entry.ordinal } : undefined} />}
                              <p className={`inline-block max-w-[90%] whitespace-pre-wrap rounded-2xl px-4 py-2 text-left text-sm [overflow-wrap:anywhere] ${incoming ? 'rounded-bl-sm bg-[#984260] text-white' : 'rounded-br-sm border bg-slate-100'}`}><ChatBody kind={entry.kind} body={entry.body} /></p>
                            </li>
                          );
                        })}
                      </ol>
                      <footer className="flex flex-wrap gap-2 border-t p-3">
                        {!older && control && (
                          <>
                            {control === 'joined' && <span>With a team member</span>}
                            {triage && reply && ((control === 'ai' && !takeoverOff) || control === 'waiting') && <Button disabled={busy} onClick={() => act(control === 'ai' ? 'takeover' : 'claim')}>{control === 'ai' ? 'Take over' : 'Join chat'}</Button>}
                            {triage && control !== 'ai' && !returnOff && <Button disabled={busy} onClick={() => act('return')}>Return to AI</Button>}
                            {withheld && <p className="text-sm">Some choices are hidden. Ask an administrator to check missing or duplicate team names.</p>}
                            {triage && control !== 'ai' && !!recipients.length && (
                              <form
                                key={`${selected.conversation + selected.revision}route`}
                                className="flex min-w-0 flex-wrap items-center gap-2"
                                onSubmit={(event) => {
                                  event.preventDefault();
                                  act('transfer', String(new FormData(event.currentTarget).get('recipient') ?? ''));
                                }}
                              >
                                <select required disabled={busy} name="recipient" aria-label="Assign conversation to" defaultValue="" className="max-w-full rounded-md border bg-white p-2">
                                  <option disabled value="">Choose team member</option>
                                  {recipients.map(person => <option key={person.revision} value={person.revision}>{person.name}</option>)}
                                </select>
                                <Button variant="outline" type="submit" disabled={busy}>Assign chat</Button>
                              </form>
                            )}
                            {trial && voiceHost && !busy && !working && !uncertain && reply && control === 'mine' && end && (
                              <VoiceDraft host={voiceHost} lock={lock} scope={JSON.stringify({ user, org, grant, conversation: selected.conversation, revision: selected.revision, seen: end.ordinal })} />
                            )}
                            {reply && control === 'mine' && (
                              <form
                                className="flex w-full flex-wrap gap-2"
                                key={selected.conversation + selected.revision}
                                onSubmit={(event) => {
                                  event.preventDefault();
                                  act('reply', String(new FormData(event.currentTarget).get('text') ?? ''));
                                }}
                              >
                                <textarea required name="text" aria-label="Message customer" className="w-full rounded-md border p-2" maxLength={4096} disabled={busy} />
                                <Button type="submit" disabled={busy}>Send message</Button>
                              </form>
                            )}
                          </>
                        )}
                        {triage && selected.archive && (selected.owner === 'ai' || control) && !older && (
                          <>
                            <Button
                              disabled={busy}
                              variant="outline"
                              onClick={() => load({ action: 'archive', user, org, grant, conversation: selected.conversation, revision: selected.revision, ordinal: end.ordinal, closed: !selected.archive!.closed, version: selected.archive!.version, retry: crypto.randomUUID() }, selected)}
                            >
                              {selected.archive.closed ? 'Reopen conversation' : 'Close conversation'}
                            </Button>
                            <span className="text-xs">Closing keeps unread messages and outstanding work open.</span>
                          </>
                        )}
                        {older ? <Button disabled={busy} onClick={() => detail(selected, end.ordinal)}>Load next messages</Button> : <Button disabled={busy} onClick={() => load({ action: 'read', user, org, grant, conversation: selected.conversation, revision: selected.revision, read: end.ordinal })}>Mark through here as read</Button>}
                      </footer>
                    </article>
                  )
                : <p className="hidden self-center p-6 text-center text-slate-600 md:block">Select a conversation to view its history.</p>}
            </div>
          )}
        </section>
      </fieldset>
      {assistance && (
        <fieldset disabled={busy} className="min-w-0">
          <Enquiries
            user={user}
            org={org}
            voice={trial && voiceHost && !busy ? { host: voiceHost, lock } : undefined}
            panel={panel}
            onBusy={setWorking}
            onMutation={() => setStaleEnquiries(true)}
            returnToChat={selected
              ? () => {
                  heading.current?.focus();
                  heading.current?.scrollIntoView({ block: 'center' });
                }
              : undefined}
          />
        </fieldset>
      )}
    </div>
  );
}
