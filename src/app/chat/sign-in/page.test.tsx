import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import CustomerSignIn from './page';

// ADR-012 5B: only the chat that opened this window gets a fresh token. Clerk is mocked.
const getToken = vi.fn(async (options?: { skipCache: boolean }) => options?.skipCache ? 'fresh.jwt.x' : 'cached.jwt.x');
const auth = { isLoaded: true, isSignedIn: true, getToken, signOut: vi.fn() };
vi.mock('@clerk/nextjs', () => ({
  ClerkProvider: ({ children }: { children: unknown }) => children,
  SignIn: () => null,
  useAuth: () => auth,
}));

const opener = { postMessage: vi.fn() };

async function deliver(data: unknown, origin: string, source: unknown) {
  const event = new MessageEvent('message', { data, origin });
  Object.defineProperty(event, 'source', { value: source });
  await act(async () => {
    window.dispatchEvent(event);
  });
}
const request = { type: 'dc-customer-token-request', id: 'r1' };

beforeEach(() => {
  getToken.mockClear();
  opener.postMessage.mockClear();
  vi.stubGlobal('opener', opener);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it('answers its opener on this origin with an uncached token', async () => {
  render(<CustomerSignIn />);
  await screen.findByText(/^Signed in\./);
  getToken.mockClear();
  opener.postMessage.mockClear();
  await deliver(request, window.location.origin, opener);

  expect(getToken).toHaveBeenCalledWith({ skipCache: true });
  expect(opener.postMessage).toHaveBeenCalledWith({ type: 'dc-customer-token', jwt: 'fresh.jwt.x', id: 'r1' }, window.location.origin);
});

it.each([
  ['a foreign source', window.location.origin, {}, request],
  ['a foreign origin', 'https://evil.example', opener, request],
  ['another message', window.location.origin, opener, { type: 'other', id: 'r1' }],
  ['no identity', window.location.origin, opener, { type: request.type }],
])('makes no token call and no reply for %s', async (_, origin, source, data) => {
  render(<CustomerSignIn />);
  await screen.findByText(/^Signed in\./);
  getToken.mockClear();
  opener.postMessage.mockClear();
  await deliver(data, origin, source);

  expect(getToken).not.toHaveBeenCalled();
  expect(opener.postMessage).not.toHaveBeenCalled();
});
