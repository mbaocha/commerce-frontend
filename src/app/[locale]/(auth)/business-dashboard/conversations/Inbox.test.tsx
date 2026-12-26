import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useImperativeHandle } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DashboardNavigationTabs } from '@/components/DashboardNavigationTabs';
import type { Summary } from '@/services/chatInbox';

import { browseInbox, chatAlerts, loadAssistance, loadCategories, loadStaff, saveCapabilities } from './actions';
import Categories from './Categories';
import Inbox, { reviewDetail, reviewLabel } from './Inbox';
import Conversations from './page';

vi.mock('./actions', () => ({ browseInbox: vi.fn(), chatAlerts: vi.fn(), configureChat: vi.fn(), loadAssistance: vi.fn(), loadCategories: vi.fn(), loadStaff: vi.fn(), saveCapabilities: vi.fn(), saveCategory: vi.fn(), saveStaff: vi.fn() }));
vi.mock('@clerk/nextjs', () => ({ useAuth: () => ({ isLoaded: true, userId: 'user', orgId: 'org' }) }));
vi.mock('next/navigation', () => ({ useParams: () => ({ locale: 'en' }), usePathname: () => '/en/business-dashboard', useSearchParams: () => new URLSearchParams() }));
const gate = vi.hoisted(() => ({ leave: (): boolean => true }));
vi.mock('./Enquiries', () => ({
  default: function Panel({ panel }: { panel: import('react').Ref<{ show: (id: string) => void; leave: () => boolean }> }) {
    useImperativeHandle(panel, () => ({ show: () => {}, leave: () => gate.leave() }));
    return <p>Enquiry panel</p>;
  },
}));
vi.mock('./VoiceDraft', () => ({ default: () => null }));

const browse = vi.mocked(browseInbox);
const alerts = { unknown: false, pending: false, failed: false, skipped: false };
const row = (n: number, review?: 'human' | 'action' | 'unknown', closed = false): Summary => ({
  conversation: `0000000${n}-0000-4000-8000-000000000000`,
  owner: 'human',
  revision: 1,
  stamp: 1_700_000_000_000_000,
  preview: `Preview ${n}`,
  unread: false,
  kind: 'customer',
  archive: { closed, version: 1 },
  attention: { ...(review ? { review } : {}), alerts, open: 0, unassigned: 0 },
});
const page = (rows: Summary[], more = false) => ({ grant: 'b12889ff-8518-4f4d-8ed3-77cc297b61ee', triage: true, reply: true, result: { rows, more } });

describe('ADR-011 review status (A06)', () => {
  it('gives each emitted code a distinct label and detail and shows nothing when clear', () => {
    const codes = ['action', 'unknown'] as const;
    const labels = codes.map(code => reviewLabel(row(1, code)));
    const details = codes.map(code => reviewDetail(row(1, code)));

    expect(labels).toEqual(['Booking action needs staff', 'AI can\'t resume this chat right now']);
    expect(details).toEqual([
      'AI can help with other questions. The booking action stays with your team until it is resolved.',
      'Review status couldn’t be confirmed, so your team keeps this chat.',
    ]);
    expect(new Set([...labels, ...details]).size).toBe(4);
    expect([...labels, ...details].join(' ')).not.toMatch(/condition|satisf|approved|committed/i);
    // ADR-012 D03: a legacy 'human' value (never emitted by Core) fails safe with the unknown wording.
    expect(reviewLabel(row(1, 'human'))).toBe(labels[1]);
    expect(reviewDetail(row(1, 'human'))).toBe(details[1]);
    expect(reviewLabel(row(1))).toBe('');
    expect(reviewDetail(row(1))).toBe('');
    expect(reviewLabel({ ...row(1), attention: undefined })).toBe('');
  });
});

describe('ADR-011 review status in the inbox (A06, A07)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(loadAssistance).mockResolvedValue(true);
  });

  it('labels reviewed chats, including a closed one, under All, Reviews and Closed', async () => {
    const open = [row(1, 'action'), row(2, 'unknown', true), row(3)];
    browse.mockResolvedValueOnce(page(open)).mockResolvedValueOnce(page([row(2, 'unknown', true)]));
    render(<Inbox user="user" org="org" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open inbox' }));
    const chat = (n: number) => screen.queryByRole('button', { name: new RegExp(`Preview ${n}`) });

    expect(within(await screen.findByRole('button', { name: /Preview 1/ })).getByText('Booking action needs staff')).toBeVisible();
    expect(within(chat(2)!).getByText('AI can\'t resume this chat right now')).toBeVisible();
    expect(within(chat(3)!).queryByText(/staff|resume/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: /Reviews/ }));

    expect(chat(1)).toBeVisible();
    expect(chat(2)).toBeVisible();
    expect(chat(3)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: /Closed/ }));

    await waitFor(() => expect(chat(1)).not.toBeInTheDocument());

    expect(screen.getByRole('radio', { name: /Closed/ })).toBeChecked();
    expect(browse).toHaveBeenLastCalledWith({ action: 'open', user: 'user', org: 'org', listing: 'closed' });
    expect(within(chat(2)!).getByText('AI can\'t resume this chat right now')).toBeVisible();
  });
});

describe('ADR-011 inbox tab transitions (P3-5)', () => {
  const grant = 'b12889ff-8518-4f4d-8ed3-77cc297b61ee';
  const base = { action: 'open', user: 'user', org: 'org' };
  const chat = (n: number) => screen.queryByRole('button', { name: new RegExp(`Preview ${n}`) });
  const tab = (name: RegExp) => screen.getByRole('radio', { name });
  const choose = (name: RegExp) => fireEvent.click(tab(name));
  async function opened(rows: Summary[], more = false) {
    browse.mockResolvedValueOnce(page(rows, more));
    render(<Inbox user="user" org="org" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open inbox' }));
    await screen.findByRole('button', { name: /Preview 1/ });
  }

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('ResizeObserver', class {
      observe() {} disconnect() {} unobserve() {}
    });
    vi.mocked(loadAssistance).mockResolvedValue(true);
    gate.leave = () => true;
  });

  it('moves between Active and Closed with server listings and replaces the rows each time', async () => {
    await opened([row(1), row(2, undefined, true)]);
    browse.mockResolvedValueOnce(page([row(1), row(3)]));
    choose(/Active/);
    await waitFor(() => expect(chat(3)).toBeVisible());

    expect(browse).toHaveBeenLastCalledWith({ ...base, listing: 'open' });
    expect(tab(/Active/)).toBeChecked();
    expect(chat(2)).not.toBeInTheDocument();

    browse.mockResolvedValueOnce(page([row(2, undefined, true)]));
    choose(/Closed/);
    await waitFor(() => expect(chat(2)).toBeVisible());

    expect(browse).toHaveBeenLastCalledWith({ ...base, listing: 'closed' });
    expect(tab(/Closed/)).toBeChecked();
    expect(chat(1)).not.toBeInTheDocument();
    expect(chat(3)).not.toBeInTheDocument();

    browse.mockResolvedValueOnce(page([row(1)]));
    choose(/Active/);
    await waitFor(() => expect(chat(1)).toBeVisible());

    expect(browse).toHaveBeenLastCalledWith({ ...base, listing: 'open' });
    expect(tab(/Active/)).toBeChecked();
    expect(chat(2)).not.toBeInTheDocument();
    expect(browse).toHaveBeenCalledTimes(4);
  });

  it.each([['Active', 'open', 'Reviews', /Reviews/], ['Closed', 'closed', 'Takeover', /Takeover/]] as const)(
    'leaves the %s listing for the chosen client tab %s without a listing and then returns to Active',
    async (from, listing, to, toName) => {
      await opened([row(1, 'action'), row(2, 'unknown', true), row(3)]);
      browse.mockResolvedValueOnce(page([row(1, 'action', listing === 'closed'), row(3, undefined, listing === 'closed')]));
      choose(new RegExp(from));
      await waitFor(() => expect(browse).toHaveBeenLastCalledWith({ ...base, listing }));
      await screen.findByRole('button', { name: /Preview 3/ });

      browse.mockResolvedValueOnce(page([row(1, 'action'), row(2, 'unknown', true), row(3)]));
      choose(toName);
      await waitFor(() => expect(tab(toName)).toBeChecked());

      expect(browse).toHaveBeenLastCalledWith(base);
      expect(browse.mock.calls.at(-1)![0]).not.toHaveProperty('listing');
      expect(screen.getByRole('radio', { name: new RegExp(to) })).toBeChecked();
      expect(tab(/All/)).not.toBeChecked();

      await waitFor(() => expect(chat(2)).toBeVisible());

      browse.mockResolvedValueOnce(page([row(1, 'action'), row(3)]));
      choose(/Active/);
      await waitFor(() => expect(browse).toHaveBeenLastCalledWith({ ...base, listing: 'open' }));
      await waitFor(() => expect(tab(/Active/)).toBeChecked());

      expect(chat(2)).not.toBeInTheDocument();
    },
  );

  it.each([['Active', 'open'], ['Closed', 'closed']] as const)('carries the %s listing when loading more chats and appends the rows', async (name, listing) => {
    await opened([row(1)]);
    const first = row(1, undefined, listing === 'closed');
    browse.mockResolvedValueOnce(page([first], true));
    choose(new RegExp(name));
    fireEvent.click(await screen.findByRole('button', { name: 'Load more chats' }));
    await waitFor(() => expect(browse).toHaveBeenCalledTimes(3));

    expect(browse).toHaveBeenLastCalledWith({ action: 'next', user: 'user', org: 'org', grant, before: first.stamp, cursor: first.conversation, listing });
  });

  it('appends the next page to the loaded rows', async () => {
    await opened([row(1)], true);
    browse.mockResolvedValueOnce(page([row(1), row(4)]));
    fireEvent.click(screen.getByRole('button', { name: 'Load more chats' }));

    expect(await screen.findByRole('button', { name: /Preview 4/ })).toBeVisible();
    expect(chat(1)).toBeVisible();
    expect(browse.mock.calls.at(-1)![0]).not.toHaveProperty('listing');
  });

  it('refreshes after marking a chat as read in the current listing', async () => {
    await opened([row(1), row(2, undefined, true)]);
    browse.mockResolvedValueOnce(page([row(1)]));
    choose(/Active/);
    await waitFor(() => expect(tab(/Active/)).toBeChecked());
    await waitFor(() => expect(chat(2)).not.toBeInTheDocument());
    browse.mockResolvedValueOnce({
      grant,
      triage: true,
      reply: true,
      result: { control: 'ai', owner: 'ai', revision: 1, recipients: [], withheld: false, archive: { closed: false, version: 1 }, more: false, messages: [{ ordinal: 1, kind: 'customer', body: 'Hello there', stamp: 1_700_000_000_000_000 }] },
    });
    fireEvent.click(await screen.findByRole('button', { name: /Preview 1/ }));
    const marker = await screen.findByRole('button', { name: 'Mark through here as read' });
    browse.mockResolvedValueOnce({ grant, triage: true, reply: true, result: { read: 1 } }).mockResolvedValueOnce(page([row(1), row(5)]));
    fireEvent.click(marker);
    await screen.findByText('Read progress saved. Inbox refreshed.');

    expect(browse).toHaveBeenNthCalledWith(4, expect.objectContaining({ action: 'read', read: 1 }));
    expect(browse).toHaveBeenNthCalledWith(5, { ...base, listing: 'open' });
    expect(await screen.findByRole('button', { name: /Preview 5/ })).toBeVisible();
  });

  it('shows the filter controls on an empty listing tab', async () => {
    await opened([row(1)]);
    browse.mockResolvedValueOnce(page([]));
    choose(/Closed/);
    await screen.findByText('No conversations to show.');

    expect(screen.getByRole('group', { name: 'Filter loaded chats' })).toBeVisible();
    expect(tab(/Closed/)).toBeChecked();
    expect(tab(/Active/)).toBeVisible();
    expect(tab(/All/)).toBeVisible();
  });

  it.each([[/Active/], [/Reviews/]])('keeps the current tab when leaving the open panel is refused (%s)', async (target) => {
    vi.mocked(loadAssistance).mockResolvedValue(true);
    await opened([row(1, 'action'), row(2)]);
    await screen.findByText('Enquiry panel');
    gate.leave = vi.fn(() => false);
    choose(target);

    expect(gate.leave).toHaveBeenCalled();
    expect(tab(/All/)).toBeChecked();
    expect(browse).toHaveBeenCalledTimes(1);
    expect(chat(2)).toBeVisible();
  });
});

describe('ADR-011 tenant enablement in the dashboard', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
  });

  it('shows the enquiry panel only when the server says the business has assistance, also in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.mocked(loadAssistance).mockResolvedValueOnce(true);
    const listed = render(<Inbox user="user" org="org" />);

    expect(await screen.findByText('Enquiry panel')).toBeVisible();

    listed.unmount();
    vi.unstubAllEnvs();
    vi.mocked(loadAssistance).mockResolvedValueOnce(false);
    render(<Inbox user="user" org="org" />);
    await waitFor(() => expect(loadAssistance).toHaveBeenCalledTimes(2));

    expect(screen.queryByText('Enquiry panel')).not.toBeInTheDocument();
  });

  it.each([[true, 0], [false, 1]])('with routing %s shows the inactive notice %i times', async (routing, notices) => {
    vi.mocked(loadCategories).mockResolvedValueOnce({ orgId: 'org', actor: 'user', revision: null, items: [], responders: [], routing, capabilities: { enquiry_enabled: false, takeover_enabled: false } });
    render(<Categories />);

    expect(screen.queryByText('Routing is not active yet.')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Load categories' }));
    await screen.findByText('No categories configured.');

    expect(screen.queryAllByText('Routing is not active yet.')).toHaveLength(notices);
  });

  it.each([['saved', 'r2', 'Assistance settings saved.', true], ['refused', null, 'Change unconfirmed. Check the refreshed list before trying again.', false]])('a %s capability change shows the stored settings', async (_, saved, status, stored) => {
    const data = { orgId: 'org', actor: 'user', items: [], responders: [], routing: true };
    vi.mocked(loadCategories)
      .mockResolvedValueOnce({ ...data, revision: 'r1', capabilities: { enquiry_enabled: false, takeover_enabled: false } })
      .mockResolvedValueOnce({ ...data, revision: saved ?? 'r1', capabilities: { enquiry_enabled: stored, takeover_enabled: false } });
    vi.mocked(saveCapabilities).mockResolvedValueOnce(saved);
    render(<Categories />);
    fireEvent.click(screen.getByRole('button', { name: 'Load categories' }));
    const enquiry = await screen.findByRole('checkbox', { name: 'Customers can send questions to the team' });
    fireEvent.click(enquiry);
    fireEvent.click(screen.getByRole('button', { name: 'Save assistance settings' }));
    await screen.findByText(status);

    expect(saveCapabilities).toHaveBeenCalledWith({ orgId: 'org', actor: 'user', revision: 'r1', enquiry_enabled: true, takeover_enabled: false });
    expect(screen.getByRole('checkbox', { name: 'Customers can send questions to the team', checked: stored })).toBeVisible();
  });
});

describe('ADR-012 staff takeover while the business has it disabled', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('ResizeObserver', class {
      observe() {} disconnect() {} unobserve() {}
    });
    vi.mocked(loadAssistance).mockResolvedValue(true);
    gate.leave = () => true;
  });

  it.each([['ai', false, 'Take over', false], ['ai', undefined, 'Take over', true], ['waiting', false, 'Join chat', true]] as const)('a %s chat with takeover %s shows %s: %s', async (control, takeover, name, shown) => {
    browse.mockResolvedValueOnce(page([row(1)])).mockResolvedValueOnce({
      grant: page([]).grant,
      triage: true,
      reply: true,
      result: { control, ...(takeover === false ? { takeover } : {}), owner: control === 'ai' ? 'ai' : 'human', revision: 1, recipients: [], withheld: false, archive: { closed: false, version: 1 }, more: false, messages: [{ ordinal: 1, kind: 'customer', body: 'Hello there', stamp: 1_700_000_000_000_000 }] },
    });
    render(<Inbox user="user" org="org" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open inbox' }));
    fireEvent.click(await screen.findByRole('button', { name: /Preview 1/ }));
    await screen.findByRole('button', { name: 'Mark through here as read' });

    expect(!!screen.queryByRole('button', { name })).toBe(shown);
  });
});

describe('ADR-012 3E takeover waiting time', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(loadAssistance).mockResolvedValue(true);
  });

  it('shows how long a takeover request has waited, including on a closed chat', async () => {
    const since = (Date.now() - (5 * 60_000 + 1000)) * 1000;
    browse.mockResolvedValueOnce(page([
      { ...row(1), control: 'waiting', since },
      { ...row(2, undefined, true), control: 'waiting', since },
      { ...row(3), control: 'waiting' },
      { ...row(4), control: 'joined' },
    ]));
    render(<Inbox user="user" org="org" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open inbox' }));
    const chat = (n: number) => within(screen.getByRole('button', { name: new RegExp(`Preview ${n}`) }));
    await screen.findByRole('button', { name: /Preview 1/ });

    expect(chat(1).getByText('Waiting · Open for 5 min')).toBeVisible();
    expect(chat(2).getByText('Waiting · Open for 5 min')).toBeVisible();
    expect(chat(3).getByText('Waiting')).toBeVisible();
    expect(chat(4).queryByText(/Waiting/)).not.toBeInTheDocument();
  });
});

describe('ADR-012 5A staff Return to AI follows the server hint', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('ResizeObserver', class {
      observe() {} disconnect() {} unobserve() {}
    });
    vi.mocked(loadAssistance).mockResolvedValue(true);
    gate.leave = () => true;
  });

  it.each([['offered', {}, true], ['withheld', { return: false as const }, false]])('is %s for a held chat', async (_, hint, shown) => {
    browse.mockResolvedValueOnce(page([row(1)])).mockResolvedValueOnce({
      grant: page([]).grant,
      triage: true,
      reply: true,
      result: { control: 'joined', ...hint, owner: 'human', revision: 1, recipients: [], withheld: false, archive: { closed: false, version: 1 }, more: false, messages: [{ ordinal: 1, kind: 'customer', body: 'Hello there', stamp: 1_700_000_000_000_000 }] },
    });
    render(<Inbox user="user" org="org" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open inbox' }));
    fireEvent.click(await screen.findByRole('button', { name: /Preview 1/ }));
    await screen.findByRole('button', { name: 'Mark through here as read' });

    expect(!!screen.queryByRole('button', { name: 'Return to AI' })).toBe(shown);
  });
});

describe('ADR-012 5A dashboard while assistance is off or unknown', () => {
  const states = [['off', () => vi.mocked(loadAssistance).mockResolvedValue(false)], ['refused', () => vi.mocked(loadAssistance).mockResolvedValue(null)], ['unknown', () => vi.mocked(loadAssistance).mockRejectedValue(new Error('offline'))]] as const;
  const rights = { reply: true, triage: false, history: false, reassign: false, customer_identity: false, documents: false };
  const member = { orgId: 'org', actor: 'user', user: 'staff', name: 'Sam', active: true, membership: 'm', revision: 'r', rights };
  const labels = ['Reply', 'Triage', 'Wider history', 'Reassign', 'Customer identity', 'Booking documents'];

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(loadStaff).mockResolvedValue([member]);
  });

  it.each(states)('%s: hides the inbox and keeps only email withdrawal', async (_, arrange) => {
    arrange();
    const preference = { grant: 'g', version: 'v', enabled: true };
    vi.mocked(chatAlerts).mockResolvedValueOnce(preference).mockResolvedValueOnce({ ...preference, enabled: false });
    render(<Inbox user="user" org="org" />);
    await waitFor(() => expect(loadAssistance).toHaveBeenCalled());

    expect(screen.queryByRole('button', { name: 'Open inbox' })).not.toBeInTheDocument();
    expect(screen.queryByText('Enquiry panel')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Load email settings' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Turn off email alerts' }));
    await screen.findByText('Email preference off.');

    expect(chatAlerts).toHaveBeenLastCalledWith({ user: 'user', org: 'org', ...preference, enabled: false });
    expect(screen.queryByRole('button', { name: /email alerts/ })).not.toBeInTheDocument();
  });

  it.each(states)('%s: relabels the page and limits administration to identity and revocation', async (_, arrange) => {
    arrange();
    render(<Conversations />);
    await waitFor(() => expect(loadAssistance).toHaveBeenCalled());

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Customer chat');
    expect(screen.queryByRole('heading', { name: 'Assistance categories' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Customer chat installation', hidden: true })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Load members', hidden: true }));
    await screen.findByText('Membership refreshed.');

    expect(labels.filter(name => screen.queryByRole('checkbox', { name, hidden: true }))).toEqual(['Customer identity', 'Booking documents']);
    expect(screen.getByRole('button', { name: 'Revoke all', hidden: true })).toBeInTheDocument();
    expect(screen.getByText(/grant them again if they are still needed/)).toBeInTheDocument();
  });

  it('on: keeps the heading, categories and every permission', async () => {
    vi.mocked(loadAssistance).mockResolvedValue(true);
    render(<Conversations />);
    await screen.findByRole('heading', { name: 'Assistance categories', hidden: true });

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Conversations');

    fireEvent.click(screen.getByRole('button', { name: 'Load members', hidden: true }));
    await screen.findByText('Membership refreshed.');

    expect(labels.filter(name => screen.queryByRole('checkbox', { name, hidden: true }))).toEqual(labels);
  });

  it.each(states)('%s: the dashboard link does not advertise conversations', async (_, arrange) => {
    arrange();
    render(<DashboardNavigationTabs />);
    await waitFor(() => expect(loadAssistance).toHaveBeenCalled());

    expect(screen.queryByRole('link', { name: 'Conversations' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Customer chat' })).toHaveAttribute('href', expect.stringContaining('/business-dashboard/conversations'));
  });

  it('on: the dashboard link says Conversations', async () => {
    vi.mocked(loadAssistance).mockResolvedValue(true);
    render(<DashboardNavigationTabs />);

    expect(await screen.findByRole('link', { name: 'Conversations' })).toBeVisible();
  });
});
