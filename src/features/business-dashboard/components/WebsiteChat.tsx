'use client';

import { type FormEvent, useEffect, useRef, useState } from 'react';

import { configureChat, loadWebsiteChat } from '@/app/[locale]/(auth)/business-dashboard/conversations/actions';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

type Data = NonNullable<Awaited<ReturnType<typeof loadWebsiteChat>>>;
type Site = Data['sites'][number];
// `at` is the website the message belongs to, or '' for the address form.
type Notice = { at: string; text: string };

const FAILED = 'Something went wrong. Try again.';
const LOAD_FAILED = 'We couldn\'t load website chat. You may need administrator access.';
const ADDRESS = 'website-chat-address';

function websiteOrigin(value: string) {
  const text = value.trim();
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    // An email address would otherwise be read as its domain.
    return url.protocol === 'https:' && !url.username && !url.password ? url.origin : null;
  } catch {
    return null;
  }
}

const read = () => loadWebsiteChat().catch(() => null);

const focusAddress = () => document.getElementById(ADDRESS)?.focus();

// False once the user has moved to another usable control. Disabling or removing one loses focus.
function focusIsFree() {
  const current = document.activeElement;
  return !current || current === document.body || current.matches(':disabled');
}

export default function WebsiteChat() {
  const [data, setData] = useState<Data | 'loading' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const [address, setAddress] = useState('');
  const [adding, setAdding] = useState(false);
  const [opened, setOpened] = useState<string[]>([]);
  const [focused, setFocused] = useState('');
  const mounted = useRef(false);
  const section = useRef<HTMLDivElement>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    read().then((value) => {
      if (active) {
        setData(value ?? 'failed');
      }
    });
    return () => {
      active = false;
    };
  }, [attempt]);

  useEffect(() => {
    if (focused === ADDRESS) {
      focusAddress();
    }
  }, [focused]);

  // State after an action always comes from a fresh read, never from the action itself.
  async function refresh() {
    const value = await read();
    if (mounted.current) {
      setData(value ?? 'failed');
    }
    return value;
  }

  function begin(next?: Notice) {
    setBusy(true);
    setFocused('');
    setNotice(next);
  }

  async function add(event: FormEvent) {
    event.preventDefault();
    if (busy) {
      return;
    }
    const origin = websiteOrigin(address);
    if (!origin) {
      setNotice({ at: '', text: 'Enter your website\'s address, like https://www.example.com' });
      focusAddress();
      return;
    }
    begin();
    try {
      const site = await configureChat({ action: 'preview', origin });
      if (!mounted.current) {
        return;
      }
      if (site) {
        await refresh();
        if (!mounted.current) {
          return;
        }
        setAdding(false);
        setAddress('');
        setOpened(previous => [...previous, origin]);
        if (focusIsFree()) {
          setFocused(origin);
        }
      } else {
        if (focusIsFree()) {
          setFocused(ADDRESS);
        }
        setNotice({ at: '', text: 'This website isn\'t set up for chat yet. Check the address, or contact DialogCart to add it.' });
      }
    } catch {
      if (!mounted.current) {
        return;
      }
      // Keeps the form, and so the message, on screen even if the website was added.
      setAdding(true);
      setNotice({ at: '', text: FAILED });
      await refresh();
      if (!mounted.current) {
        return;
      }
      if (focusIsFree()) {
        setFocused(ADDRESS);
      }
    }
    setBusy(false);
  }

  async function change(site: Site, action: 'verify' | 'disable') {
    if (busy) {
      return;
    }
    const { origin, installation, revision } = site;
    begin(action === 'verify' ? { at: origin, text: 'Checking your website…' } : undefined);
    let result: Awaited<ReturnType<typeof configureChat>> = null;
    let thrown = false;
    try {
      result = await configureChat({ action, origin, installation, revision });
    } catch {
      thrown = true;
    }
    if (!mounted.current) {
      return;
    }
    const value = await refresh();
    const stored = value?.sites.find(row => row.origin === origin);
    if (!mounted.current) {
      return;
    }
    // An off website that cannot be set up shows why instead of its steps.
    const noSteps = stored && !stored.enabled && (!stored.available || value?.service === null);
    let text = '';
    if (action === 'disable') {
      text = stored?.enabled ? 'Chat wasn\'t turned off. Try again.' : '';
    } else if (noSteps) {
      text = '';
    } else if (thrown) {
      text = FAILED;
    } else if (!result && stored && !stored.enabled) {
      text = stored.revision === revision
        ? 'We couldn\'t find the code on your website. Check both steps, then try again.'
        : 'Your code has changed. Copy both parts again, then try again.';
    }
    setNotice(text ? { at: origin, text } : undefined);
    if (stored && focusIsFree()) {
      setFocused(origin);
    }
    setBusy(false);
  }

  function retry() {
    setNotice(undefined);
    setData('loading');
    setAttempt(value => value + 1);
    section.current?.focus();
  }

  return (
    <div ref={section} role="group" tabIndex={-1} aria-labelledby="website-chat-title" className="divide-y divide-border rounded-lg border border-border bg-card shadow-sm">
      <div className="space-y-1 p-4">
        <h4 id="website-chat-title" className="text-sm font-medium text-foreground">Website chat</h4>
        <p className="text-sm text-muted-foreground">Let customers message you from your website.</p>
      </div>
      {/* Stays mounted so that loading and failure text is announced. */}
      <div className={typeof data === 'object' ? 'sr-only' : 'space-y-3 p-4'}>
        <p role="status" className={data === 'loading' ? 'text-center text-sm text-muted-foreground' : 'text-sm text-foreground'}>
          {data === 'loading' && 'Loading...'}
          {data === 'failed' && LOAD_FAILED}
        </p>
        {data === 'failed' && <Button type="button" variant="outline" className="h-11" onClick={retry}>Try again</Button>}
      </div>
      {typeof data === 'object' && (
        <>
          {data.service === null && <p className="p-4 text-sm text-foreground">Website chat isn&apos;t available right now.</p>}
          {data.sites.length > 0 && (
            <ul className="divide-y divide-border">
              {data.sites.map((site, index) => (
                <Website
                  key={site.origin}
                  id={`website-chat-${index}`}
                  site={site}
                  service={data.service}
                  only={data.sites.length === 1}
                  opened={opened.includes(site.origin)}
                  busy={busy}
                  focused={focused === site.origin}
                  message={notice?.at === site.origin ? notice.text : ''}
                  onToggle={() => setOpened(previous => previous.includes(site.origin)
                    ? previous.filter(origin => origin !== site.origin)
                    : [...previous, site.origin])}
                  onVerify={() => change(site, 'verify')}
                  onDisable={() => change(site, 'disable')}
                />
              ))}
            </ul>
          )}
          {data.service !== null && (
            <div className="space-y-2 p-4">
              {adding || data.sites.length === 0
                ? (
                    <form noValidate className="space-y-2" onSubmit={add}>
                      <Label htmlFor={ADDRESS}>Website address</Label>
                      <div className="flex flex-col gap-2 sm:flex-row">
                        <Input
                          id={ADDRESS}
                          inputMode="url"
                          autoCapitalize="none"
                          autoCorrect="off"
                          className="h-11"
                          placeholder="https://www.example.com"
                          disabled={busy}
                          value={address}
                          onChange={(event) => {
                            setAddress(event.target.value);
                            setNotice(undefined);
                          }}
                        />
                        <Button type="submit" className="h-11" disabled={busy}>Continue</Button>
                      </div>
                    </form>
                  )
                : (
                    <Button
                      type="button"
                      variant="outline"
                      className="h-11"
                      disabled={busy}
                      onClick={() => {
                        setAdding(true);
                        setFocused(ADDRESS);
                      }}
                    >
                      Add another website
                    </Button>
                  )}
              <p role="status" className="min-h-4 text-sm text-muted-foreground">{notice?.at === '' ? notice.text : ''}</p>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function Website({ id, site, service, only, opened, busy, focused, message, onToggle, onVerify, onDisable }: {
  id: string;
  site: Site;
  service: string | null;
  only: boolean;
  opened: boolean;
  busy: boolean;
  focused: boolean;
  message: string;
  onToggle: () => void;
  onVerify: () => void;
  onDisable: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const confirmed = useRef(false);
  const row = useRef<HTMLLIElement>(null);
  const setup = !site.enabled && site.available && service !== null;

  useEffect(() => {
    if (focused) {
      row.current?.focus();
    }
  }, [focused]);

  return (
    <li ref={row} tabIndex={-1} aria-labelledby={id} className="space-y-3 p-4">
      <div className="flex items-start justify-between gap-4">
        <p id={id} className="min-w-0 break-all text-sm font-medium text-foreground">{site.origin}</p>
        <p role="status" className="shrink-0 text-xs text-muted-foreground">{site.enabled ? 'On' : 'Off'}</p>
      </div>
      {!site.available && service !== null && <p className="text-sm text-foreground">This website isn&apos;t approved for chat. Contact DialogCart to add it.</p>}
      {setup && !only && (
        <Button type="button" variant="outline" className="h-11" aria-expanded={opened} aria-describedby={id} disabled={busy} onClick={onToggle}>Set up</Button>
      )}
      {setup && (only || opened) && (
        <div className="space-y-3 text-sm text-muted-foreground">
          <p className="break-all">{`Step 1: Create a text file at ${site.origin}/.well-known/dialogcart-chat.txt containing exactly this:`}</p>
          <CopyBlock id={`${id}-file`} label="Copy file text" text={`${site.installation}:${site.revision}`} />
          <p>Step 2: Add this script to your homepage and every page where chat should appear:</p>
          <CopyBlock id={`${id}-script`} label="Copy script" text={`<script defer src="${service}/dialogcart-chat.js" data-installation="${site.installation}" data-revision="${site.revision}"></script>`} />
          <Button type="button" className="h-11" aria-describedby={id} disabled={busy} onClick={onVerify}>Turn on chat</Button>
        </div>
      )}
      {site.enabled && (
        <Dialog open={confirming} onOpenChange={setConfirming}>
          <DialogTrigger asChild>
            <Button
              type="button"
              variant="outline"
              className="h-11"
              aria-describedby={id}
              disabled={busy}
              onClick={() => {
                confirmed.current = false;
              }}
            >
              Turn off chat
            </Button>
          </DialogTrigger>
          <DialogContent
            // The selector enlarges the built-in close control to 44px.
            className="w-[calc(100%-2rem)] [&>button]:right-1 [&>button]:top-1 [&>button]:flex [&>button]:size-11 [&>button]:items-center [&>button]:justify-center"
            onCloseAutoFocus={(event) => {
              // The trigger is gone or disabled after confirming, so focus stays on this website.
              if (confirmed.current) {
                event.preventDefault();
                row.current?.focus();
              }
            }}
          >
            <DialogHeader className="pr-8">
              <DialogTitle className="break-all leading-snug">{`Turn off chat on ${site.origin}?`}</DialogTitle>
              <DialogDescription>Customers chatting now will lose access straight away. To turn chat on again, you&apos;ll need to put new code on your website.</DialogDescription>
            </DialogHeader>
            <DialogFooter className="gap-2">
              <Button type="button" variant="outline" className="h-11" onClick={() => setConfirming(false)}>Keep chat on</Button>
              <Button
                type="button"
                variant="destructive"
                className="h-11"
                onClick={() => {
                  confirmed.current = true;
                  setConfirming(false);
                  onDisable();
                }}
              >
                Turn off chat
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      <p role="status" className="min-h-4 text-sm text-muted-foreground">{message}</p>
    </li>
  );
}

function CopyBlock({ id, label, text }: { id: string; label: string; text: string }) {
  // Remembers which text was copied, so a changed code is never reported as copied.
  const [result, setResult] = useState<{ text: string; message: string }>();

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setResult({ text, message: 'Copied' });
    } catch {
      setResult({ text, message: 'Couldn\'t copy. Select the text and copy it.' });
    }
  }

  return (
    <div className="space-y-2">
      <code id={id} className="block select-all break-all rounded-md bg-muted p-3 text-xs text-foreground">{text}</code>
      <Button type="button" variant="outline" className="h-11" aria-describedby={id} onClick={copy}>{label}</Button>
      <p role="status" className="min-h-4 text-xs">{result?.text === text ? result.message : ''}</p>
    </div>
  );
}
