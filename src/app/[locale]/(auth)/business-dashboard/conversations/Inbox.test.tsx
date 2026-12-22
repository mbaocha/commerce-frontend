import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Summary } from '@/services/chatInbox';

import { browseInbox } from './actions';
import Inbox, { reviewDetail, reviewLabel } from './Inbox';

vi.mock('./actions', () => ({ browseInbox: vi.fn(), chatAlerts: vi.fn() }));
vi.mock('./Enquiries', () => ({ default: () => null }));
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
const page = (rows: Summary[]) => ({ grant: 'b12889ff-8518-4f4d-8ed3-77cc297b61ee', triage: true, reply: true, result: { rows, more: false } });

describe('ADR-011 review status (A06)', () => {
  it('gives each code a distinct label and detail and shows nothing when clear', () => {
    const codes = ['human', 'action', 'unknown'] as const;
    const labels = codes.map(code => reviewLabel(row(1, code)));
    const details = codes.map(code => reviewDetail(row(1, code)));

    expect(labels).toEqual(['Staff handle this chat', 'Booking action needs staff', 'AI can\'t resume this chat right now']);
    expect(details).toEqual([
      'This service requires your team to handle the conversation.',
      'AI can help with other questions. The booking action stays with your team until it is resolved.',
      'Review status couldn’t be confirmed, so your team keeps this chat.',
    ]);
    expect(new Set([...labels, ...details]).size).toBe(6);
    expect([...labels, ...details].join(' ')).not.toMatch(/condition|satisf|approved|committed/i);
    expect(reviewLabel(row(1))).toBe('');
    expect(reviewDetail(row(1))).toBe('');
    expect(reviewLabel({ ...row(1), attention: undefined })).toBe('');
  });
});

describe('ADR-011 review status in the inbox (A06, A07)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('labels reviewed chats, including a closed one, under All, Reviews and Closed', async () => {
    const open = [row(1, 'action'), row(2, 'unknown', true), row(3)];
    browse.mockResolvedValueOnce(page(open)).mockResolvedValueOnce(page([row(2, 'unknown', true)]));
    render(<Inbox user="user" org="org" />);
    fireEvent.click(screen.getByRole('button', { name: 'Open inbox' }));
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
