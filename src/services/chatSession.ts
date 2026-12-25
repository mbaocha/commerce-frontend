// Not `server-only`: the WhatsApp worker reaches this outside a React server build.
import { clerkClient } from '@clerk/nextjs/server';

import type { CustomerIdentity } from './customerSession';
import { verifyCustomerToken } from './customerSession';

// ADR-012 6E-b: the only place that reads a provider session. No cache.
const CLERK_TIMEOUT_MS = 5000;
const FACTOR_MINUTES = 10;
export const PROOF_WINDOW_MS = 10 * 60 * 1000;

export type Liveness = 'live' | 'lapsed' | 'unavailable';
type Session = Awaited<ReturnType<Awaited<ReturnType<typeof clerkClient>>['sessions']['getSession']>>;

async function bounded<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Provider timeout')), CLERK_TIMEOUT_MS);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

// An unknown session is an answer. A network fault, throttling, a 5xx or a refused server credential is not.
async function readSession(sessionId: string): Promise<Session | 'missing' | 'unavailable'> {
  try {
    const client = await clerkClient();
    return await bounded(client.sessions.getSession(sessionId));
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status;
    return status === 400 || status === 404 || status === 422 ? 'missing' : 'unavailable';
  }
}

const future = (value: unknown, now: number) => typeof value === 'number' && Number.isFinite(value) && value > now;

function active(session: Session, now: number) {
  return session.status === 'active' && future(session.expireAt, now) && future(session.abandonAt, now);
}

// Run before any lock. `expected` is the subject, or a test of the subject the session belongs to.
export async function sessionLiveness(sessionId: string, expected: string | ((subject: string) => boolean | Promise<boolean>)): Promise<Liveness> {
  const session = await readSession(sessionId);
  if (session === 'missing') {
    return 'lapsed';
  }
  if (session === 'unavailable') {
    return 'unavailable';
  }
  if (!active(session, Date.now()) || typeof session.userId !== 'string') {
    return 'lapsed';
  }
  const matches = typeof expected === 'string' ? session.userId === expected : await expected(session.userId);
  return matches ? 'live' : 'lapsed';
}

const SESSION_PAGE = 100;
const SESSION_PAGES = 10;

// Whether the customer who holds `sessionId` has an active session `matches` accepts. False also when
// the provider cannot say, or does not say in time: a caller may act only on a session proven live.
export async function hasActiveSession(sessionId: string, matches: (subject: string, session: string) => boolean): Promise<boolean> {
  try {
    return await bounded((async () => {
      const client = await clerkClient();
      const { userId } = await client.sessions.getSession(sessionId);
      for (let page = 0; page < SESSION_PAGES; page++) {
        const { data } = await client.sessions.getSessionList({ userId, status: 'active', limit: SESSION_PAGE, offset: page * SESSION_PAGE });
        if (data.some(session => session.userId === userId && active(session, Date.now()) && matches(userId, session.id))) {
          return true;
        }
        if (data.length < SESSION_PAGE) {
          break;
        }
      }
      return false;
    })());
  } catch {
    return false;
  }
}

// Sign-out ends the session of the verified token, never one named by the request body.
// `confirmed` is false unless the provider acknowledged it or now reports it revoked. Never retried here.
export async function revokeOwnSession(authorization: unknown): Promise<'confirmed' | 'unconfirmed' | 'unauthenticated'> {
  const token = typeof authorization === 'string' && authorization.startsWith('Bearer ') ? authorization.slice(7) : null;
  const identity = await verifyCustomerToken(token);
  if (!identity) {
    return 'unauthenticated';
  }
  try {
    const client = await clerkClient();
    await bounded(client.sessions.revokeSession(identity.session));
    return 'confirmed';
  } catch {
    const session = await readSession(identity.session);
    return typeof session === 'object' && session.status === 'revoked' ? 'confirmed' : 'unconfirmed';
  }
}

// Recent verification for flows 1 and 3. `stale` asks the page to reverify or sign in again; it fails closed.
export async function recentVerification(identity: CustomerIdentity, linkIssuedAt: number): Promise<'recent' | 'stale' | 'unavailable'> {
  const age = identity.factorAge;
  if (age !== undefined) {
    return age >= 0 && age <= FACTOR_MINUTES ? 'recent' : 'stale';
  }
  // Session-creation proof: only a token without a factor age. A revoked session is not active, so it cannot serve.
  const session = await readSession(identity.session);
  if (session === 'unavailable') {
    return 'unavailable';
  }
  const now = Date.now();
  if (session === 'missing' || !active(session, now) || session.userId !== identity.subject) {
    return 'stale';
  }
  const created: unknown = session.createdAt;
  return typeof created === 'number' && created > linkIssuedAt && created > now - PROOF_WINDOW_MS && created <= now ? 'recent' : 'stale';
}
