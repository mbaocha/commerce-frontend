import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import ChannelLink from './page';

// ADR-012 6E-b continuation page. Clerk is mocked.
const auth = { isLoaded: true, isSignedIn: true, getToken: vi.fn(async () => 'fresh.jwt.x'), signOut: vi.fn() };
const redeem = vi.fn();
vi.mock('@clerk/nextjs', () => ({
  ClerkProvider: ({ children }: { children: unknown }) => children,
  SignIn: () => null,
  useAuth: () => auth,
  useReverification: () => redeem,
}));

const secret = 's'.repeat(43);
let revoked = true;
const fetcher = vi.fn(async (_url: string, init: { body: string }) => Response.json(JSON.parse(init.body).action === 'link-open'
  ? { business: 'Fixture Salon', purpose: 'whatsapp_verify' }
  : { confirmed: revoked }));
const actions = () => fetcher.mock.calls.map(([, init]) => JSON.parse(init.body).action);

beforeEach(() => {
  revoked = true;
  auth.signOut.mockClear();
  fetcher.mockClear();
  redeem.mockReset();
  sessionStorage.clear();
  vi.stubGlobal('fetch', fetcher);
  location.hash = secret;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function refused() {
  // Reverification answered with an existing session, or closed by the customer.
  redeem.mockRejectedValue(Object.assign(new Error('session_exists'), { errors: [{ code: 'session_exists' }] }));
  render(<ChannelLink />);
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));
  return screen.findByRole('button', { name: 'Sign in again' });
}

it('names the business, removes the secret from the address and waits for confirmation', async () => {
  render(<ChannelLink />);

  await screen.findByRole('heading', { name: 'Confirm your WhatsApp chat with Fixture Salon' });
  screen.getByText(/^Signing in again ends your earlier sign-in\./);

  expect(location.hash).toBe('');
  expect(actions()).toEqual(['link-open']);
  expect(redeem).not.toHaveBeenCalled();
});

it('ends the earlier sign-in at the server before the browser signs out', async () => {
  fireEvent.click(await refused());

  await waitFor(() => expect(auth.signOut).toHaveBeenCalledWith({ redirectUrl: '/chat/link' }));

  expect(actions()).toEqual(['link-open', 'sign-out']);
});

it('stays signed in when the earlier sign-in could not be confirmed ended', async () => {
  revoked = false;
  fireEvent.click(await refused());

  await screen.findByText('We couldn’t end your earlier sign-in. Try again.');

  expect(auth.signOut).not.toHaveBeenCalled();
});

it('asks to try again, keeping the link, when the sign-in check is unavailable', async () => {
  redeem.mockResolvedValue({ status: 'unavailable' });
  render(<ChannelLink />);
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));

  expect(await screen.findByText(/Please try again/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Confirm' })).toBeInTheDocument();
});

it('opens a joined chat in the full-page layout', async () => {
  const assign = vi.fn();
  vi.stubGlobal('location', { hash: `#${secret}`, pathname: '/chat/link', assign });
  redeem.mockResolvedValue({ status: 'joined', origin: 'https://shop.example', installation: 'inst', slot: 'main' });
  render(<ChannelLink />);
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }));

  await waitFor(() => expect(assign).toHaveBeenCalledWith('/chat?origin=https%3A%2F%2Fshop.example&installation=inst&slot=main&layout=page'));
});
