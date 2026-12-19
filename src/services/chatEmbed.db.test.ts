import { randomUUID } from 'node:crypto';

import { NextRequest } from 'next/server';
import { afterEach, expect, it, vi } from 'vitest';

import { POST } from '@/app/api/chat/route';
import { connection } from '@/libs/DB';
import { manageInstallation } from '@/services/chatAdmission';

const auth = vi.hoisted(() => vi.fn());
vi.mock('@clerk/nextjs/server', () => ({ auth }));
const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && process.env.DB_NAME === 'dialogcart_test_chat' && process.env.DB_HOST?.startsWith('/');
const own = 'https://chat.example.org';
const origin = 'https://shop.example.net';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.skipIf(!isolated)('requires current owner and both site proofs, scopes and revokes cookie access', async () => {
  const userId = randomUUID();
  const orgId = randomUUID();
  await connection.query('UPDATE organizations SET clerk_org_id=$1 WHERE id=1', [orgId]);
  await connection.query('INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES(1,$1,\'owner\')', [userId]);
  auth.mockResolvedValue({ userId, orgId, orgRole: 'org:admin' });
  vi.stubEnv('CHAT_COMMERCE_ORIGIN', own);
  vi.stubEnv('CHAT_INSTALL_ORIGINS', origin);
  const draft = await manageInstallation({ action: 'preview', origin });
  const { installation, revision } = draft!;
  const site = { installation, origin };
  const verify = { ...site, revision, action: 'verify' as const };
  const slot = randomUUID();
  const issue = { ...site, slot, action: 'issue', consent: true };
  const check = { ...site, slot, action: 'check' };
  function post(body: object, cookie = '', from = own) {
    return POST(new NextRequest(`${own}/api/chat`, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'origin': from, cookie },
    }));
  }
  const tag = `<script defer src="${own}/dialogcart-chat.js" data-installation="${installation}" data-revision="${revision}"></script>`;
  let html = tag;
  let challenge = 'wrong';
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    expect(init).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store' });

    if (url === `${origin}/`) {
      return new Response(html, { headers: { 'Content-Type': 'text/html' } });
    }

    expect(url).toBe(`${origin}/.well-known/dialogcart-chat.txt`);

    return new Response(challenge, { headers: { 'Content-Type': 'text/plain' } });
  });
  vi.stubGlobal('fetch', fetcher);

  expect((await post(issue)).status).toBe(403);
  expect(await manageInstallation({ ...verify, revision: randomUUID() })).toBeNull();

  vi.stubEnv('CHAT_INSTALL_ORIGINS', '');

  expect(await manageInstallation(verify)).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();

  vi.stubEnv('CHAT_INSTALL_ORIGINS', origin);

  expect(await manageInstallation(verify)).toBeNull();

  challenge = `${installation}:${revision}`;
  for (html of [`<!--${tag}-->`, `<template>${tag}</template>`, tag.replace(revision, randomUUID()), 'x'.repeat(524289)]) {
    expect(await manageInstallation(verify)).toBeNull();
  }
  html = tag;
  fetcher.mockRejectedValueOnce(new Error('timeout'));

  expect(await manageInstallation(verify)).toBeNull();

  auth.mockResolvedValueOnce({ userId, orgId, orgRole: 'org:admin' }).mockResolvedValueOnce({});

  expect(await manageInstallation(verify)).toBeNull();

  const results = await Promise.all([manageInstallation(verify), manageInstallation(verify)]);
  const active = results.find(Boolean)!;

  expect(results.filter(Boolean)).toHaveLength(1);
  expect(active.revision).not.toBe(revision);
  expect(await manageInstallation(verify)).toBeNull();
  expect((await connection.query('SELECT 1 FROM chat_usage WHERE installation_id=$1', [installation])).rowCount).toBe(0);

  fetcher.mockClear();
  for (const bad of [{ ...issue, organization: 2 }, { ...issue, consent: false }, { ...issue, token: 'x' }, { ...issue, origin: own }]) {
    expect((await post(bad)).status).toBe(403);
  }

  expect((await post(issue, '', origin)).status).toBe(403);

  const response = await post(issue);

  expect(await response.json()).toBe(true);

  const cookie = response.headers.get('set-cookie')!;
  for (const flag of ['secure', 'httponly', 'samesite=none', 'partitioned', 'path=/']) {
    expect(cookie.toLowerCase().includes(flag)).toBe(true);
  }
  const pair = cookie.split(';')[0]!;

  expect((await post(issue, pair)).status).toBe(403);
  expect((await post(check, pair)).status).toBe(200);
  expect((await post({ ...check, slot: randomUUID() }, pair)).status).toBe(403);
  expect((await post({ ...check, action: 'send', text: 'hello', retry: randomUUID(), revision: null, customerId: 2 }, pair)).status).toBe(403);
  expect(await manageInstallation({ ...site, revision: active.revision, action: 'disable' })).toMatchObject({ enabled: false });
  expect((await post(check, pair)).status).toBe(403);
  expect(fetcher).not.toHaveBeenCalled();
});
