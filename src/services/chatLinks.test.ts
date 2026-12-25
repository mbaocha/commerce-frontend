import { afterEach, describe, expect, it, vi } from 'vitest';

import { authorizeLinkedActor } from './chatLinks';

// ADR-012 6E-b delta B1: when a member who has lapsed cannot read the revision. Core is faked at fetch;
// what Core itself admits is proven against Core.
type Answer = number | 'timeout';

function core(history: Answer, authorize: Answer = 200) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
    const path = url.slice(url.lastIndexOf('/') + 1);
    calls.push({ path, body: JSON.parse(init.body) });
    const answer = path === 'history' ? history : authorize;
    if (answer === 'timeout') {
      throw new DOMException('timed out', 'TimeoutError');
    }
    return new Response(JSON.stringify({ revision: 7 }), { status: answer });
  }));
  return calls;
}

const ask = (binding: string | null, member: string | null = binding, returning?: boolean) => authorizeLinkedActor({ base: 'https://core:8000', secret: 'a' }, {
  organizationId: 1,
  conversationId: 'conversation',
  actorId: 'actor',
  member: { actorId: 'member', channel: 'whatsapp', binding: member },
  channel: 'web',
  binding,
  expires: Date.now() + 60_000,
  returning,
});

describe('authorizing a linked actor', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('asks once with no revision after a history 403 with a binding, in the same deadline', async () => {
    const calls = core(403);

    // The member carries no reference: the requested binding decides.
    await expect(ask('binding', null)).resolves.toEqual({ ok: true, revision: 7 });
    expect(calls.map(call => call.path)).toEqual(['history', 'authorize']);
    expect(calls[1]!.body).toMatchObject({ actor: 'actor', binding: 'binding', expected_revision: null, issued: calls[0]!.body.issued, deadline: calls[0]!.body.deadline });
  });

  it('never asks without a binding', async () => {
    const calls = core(403);

    await expect(ask(null, 'binding')).resolves.toEqual({ ok: false, reason: 'refused' });
    expect(calls.map(call => call.path)).toEqual(['history']);
  });

  it.each([[409, 'stale'], [410, 'unavailable'], [423, 'boundary'], [500, 'unavailable'], [503, 'unavailable'], ['timeout', 'unavailable']] as const)('never asks after a history %s', async (status, reason) => {
    const calls = core(status);

    await expect(ask('binding')).resolves.toEqual({ ok: false, reason });
    expect(calls.map(call => call.path)).toEqual(['history']);
  });

  // 400 is a Core that does not know the null revision: the history refusal stands.
  it.each([[400, 'refused'], [403, 'refused'], [423, 'boundary'], [503, 'unavailable'], ['timeout', 'unavailable']] as const)('does not retry a null revision answered %s', async (status, reason) => {
    const calls = core(403, status);

    await expect(ask('binding')).resolves.toEqual({ ok: false, reason });
    expect(calls.map(call => call.path)).toEqual(['history', 'authorize']);
  });

  it('keeps the numeric path: the revision read is the one expected', async () => {
    const calls = core(200);

    await expect(ask('binding')).resolves.toEqual({ ok: true, revision: 7 });
    expect(calls[1]!.body.expected_revision).toBe(7);
  });

  it('asks a return with no revision although the read succeeds', async () => {
    const calls = core(200);

    await expect(ask('binding', 'binding', true)).resolves.toEqual({ ok: true, revision: 7 });
    expect(calls[1]!.body.expected_revision).toBeNull();
    expect(calls[1]!.body).not.toHaveProperty('returning');
  });

  // 400 is an older Core, 403 one holding no such reference: neither is asked again with the number.
  it.each([[400, 'unavailable'], [403, 'refused']] as const)('never falls back to the revision when a return is answered %s', async (status, reason) => {
    const calls = core(200, status);

    await expect(ask('binding', 'binding', true)).resolves.toEqual({ ok: false, reason });
    expect(calls.map(call => call.path)).toEqual(['history', 'authorize']);
  });
});
