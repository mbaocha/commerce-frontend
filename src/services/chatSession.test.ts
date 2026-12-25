import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import contract from '../../tests/contracts/linking/boundary-responses.json';
import { authorizeLinkedActor } from './chatLinks';
import { PROOF_WINDOW_MS, recentVerification, revokeOwnSession, sessionLiveness } from './chatSession';

const clerk = vi.hoisted(() => ({ getSession: vi.fn(), revokeSession: vi.fn() }));
const verify = vi.hoisted(() => vi.fn());

vi.mock('@clerk/nextjs/server', () => ({ clerkClient: async () => ({ sessions: clerk }) }));
vi.mock('./customerSession', () => ({ verifyCustomerToken: verify }));

const now = 1_798_000_000_000;
const session = (change: object = {}) => ({
  status: 'active',
  userId: 'user_1',
  createdAt: now - 1000,
  expireAt: now + 60_000,
  abandonAt: now + 60_000,
  ...change,
});
const identity = (factorAge?: number) => ({ subject: 'user_1', session: 'sess_own', factorAge }) as never;
const issuedAt = now - 5000;

beforeEach(() => {
  vi.useFakeTimers({ now });
  clerk.getSession.mockReset().mockResolvedValue(session());
  clerk.revokeSession.mockReset().mockResolvedValue({});
  verify.mockReset().mockImplementation(async (token: string | null) => token ? { subject: 'user_1', session: 'sess_own' } : null);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('session liveness', () => {
  it('is live only for an active, unexpired session of the expected subject', async () => {
    await expect(sessionLiveness('sess_own', 'user_1')).resolves.toBe('live');
    await expect(sessionLiveness('sess_own', subject => subject === 'user_1')).resolves.toBe('live');
  });

  it.each([
    ['ended', { status: 'ended' }],
    ['removed with future times', { status: 'removed' }],
    ['replaced with future times', { status: 'replaced' }],
    ['revoked', { status: 'revoked' }],
    ['expired', { expireAt: now }],
    ['abandoned', { abandonAt: now }],
    ['without expiry', { expireAt: undefined }],
    ['another user', { userId: 'user_2' }],
    ['no user', { userId: null }],
  ])('lapses a session that is %s', async (_, change) => {
    clerk.getSession.mockResolvedValue(session(change));

    await expect(sessionLiveness('sess_own', 'user_1')).resolves.toBe('lapsed');
  });

  it.each([400, 404, 422])('lapses an unknown session (%i)', async (status) => {
    clerk.getSession.mockRejectedValue({ status });

    await expect(sessionLiveness('sess_own', 'user_1')).resolves.toBe('lapsed');
  });

  it.each([401, 403, 429, 500, undefined])('is unavailable on a provider fault (%s)', async (status) => {
    clerk.getSession.mockRejectedValue({ status });

    await expect(sessionLiveness('sess_own', 'user_1')).resolves.toBe('unavailable');
  });

  it('is unavailable when the provider does not answer in five seconds', async () => {
    clerk.getSession.mockReturnValue(new Promise(() => {}));
    const result = sessionLiveness('sess_own', 'user_1');
    await vi.advanceTimersByTimeAsync(5000);

    await expect(result).resolves.toBe('unavailable');
  });
});

describe('recent verification', () => {
  it.each([[0, 'recent'], [10, 'recent'], [11, 'stale'], [-1, 'stale']])('reads factor age %i as %s without a session read', async (age, result) => {
    await expect(recentVerification(identity(age as number), issuedAt)).resolves.toBe(result);
    expect(clerk.getSession).not.toHaveBeenCalled();
  });

  it('accepts a session created after the link when the token has no factor age', async () => {
    await expect(recentVerification(identity(), issuedAt)).resolves.toBe('recent');
    expect(clerk.getSession).toHaveBeenCalledWith('sess_own');
  });

  it.each([
    ['not active', { status: 'removed' }, issuedAt],
    ['expired', { expireAt: now }, issuedAt],
    ['abandoned', { abandonAt: now }, issuedAt],
    ['another user', { userId: 'user_2' }, issuedAt],
    ['created at the link issue', { createdAt: issuedAt }, issuedAt],
    ['created before the link', { createdAt: issuedAt - 1 }, issuedAt],
    ['older than the window', { createdAt: now - PROOF_WINDOW_MS }, now - 2 * PROOF_WINDOW_MS],
    ['created in the future', { createdAt: now + 1 }, issuedAt],
    ['without a creation time', { createdAt: undefined }, issuedAt],
  ])('is stale when the session is %s', async (_, change, linkIssued) => {
    clerk.getSession.mockResolvedValue(session(change));

    await expect(recentVerification(identity(), linkIssued)).resolves.toBe('stale');
  });

  it('fails closed on a missing or unreadable session', async () => {
    clerk.getSession.mockRejectedValueOnce({ status: 404 }).mockRejectedValueOnce({ status: 500 });

    await expect(recentVerification(identity(), issuedAt)).resolves.toBe('stale');
    await expect(recentVerification(identity(), issuedAt)).resolves.toBe('unavailable');
  });
});

describe('server revocation', () => {
  it('revokes only the session of the verified token', async () => {
    await expect(revokeOwnSession('Bearer token')).resolves.toBe('confirmed');
    expect(verify).toHaveBeenCalledWith('token');
    expect(clerk.revokeSession.mock.calls).toEqual([['sess_own']]);
  });

  it('does nothing without a verified token', async () => {
    await expect(revokeOwnSession(null)).resolves.toBe('unauthenticated');

    verify.mockResolvedValue(null);

    await expect(revokeOwnSession({ session: 'sess_other' })).resolves.toBe('unauthenticated');
    expect(clerk.revokeSession).not.toHaveBeenCalled();
  });

  it('confirms only when the provider reports the session revoked', async () => {
    clerk.revokeSession.mockRejectedValue({ status: 500 });
    clerk.getSession.mockResolvedValueOnce(session()).mockRejectedValueOnce({ status: 500 }).mockResolvedValueOnce(session({ status: 'revoked' }));

    await expect(revokeOwnSession('Bearer token')).resolves.toBe('unconfirmed');
    await expect(revokeOwnSession('Bearer token')).resolves.toBe('unconfirmed');
    await expect(revokeOwnSession('Bearer token')).resolves.toBe('confirmed');
    expect(clerk.revokeSession).toHaveBeenCalledTimes(3);
  });
});

describe('authorizing a linked actor', () => {
  const sample = contract.cases.find(row => row.name === 'authorize_boundary')!.request as Record<string, unknown>;

  it.each([
    ['authorize_boundary', 'boundary'],
    ['authorize_stale_revision', 'stale'],
    ['authorize_unchecked_conversation', 'unchecked'],
  ])('reads %s as %s with the contract request shape', async (name, reason) => {
    const found = contract.cases.find(row => row.name === name)! as unknown as { response: { status: number; body: unknown } };
    const sent: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
      if (url.endsWith('/history')) {
        return Response.json({ revision: 1 });
      }
      sent.push(JSON.parse(init.body));
      return Response.json(found.response.body, { status: found.response.status });
    }));

    const result = await authorizeLinkedActor({ base: 'http://127.0.0.1:1', secret: 'a'.repeat(64) }, {
      organizationId: 1,
      conversationId: String(sample.conversation),
      actorId: String(sample.actor),
      member: { actorId: String(sample.actor), channel: 'web', binding: null },
      channel: 'web',
      binding: String(sample.binding),
      expires: now + 60_000,
    });

    expect(result).toEqual({ ok: false, reason });
    expect(Object.keys(sent[0]!).sort()).toEqual(Object.keys(sample).sort());
  });
});
