// @vitest-environment node
import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { expect, it, vi } from 'vitest';

import { GET } from '@/app/api/internal/organizations/[organizationId]/speech/route';
import { resetInternalAuthForTests, setInternalAuthSecretForTests } from '@/libs/internalAuth';
import { offboardAttachments } from '@/services/attachmentDeletion';

import { loadSpeechSettings, saveSpeechSettings } from './speech';

const auth = vi.hoisted(() => vi.fn());
vi.mock('@clerk/nextjs/server', () => ({ auth }));

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && /^dialogcart_test[a-z0-9_]*$/.test(process.env.DB_NAME ?? '')
  && process.env.DB_HOST?.startsWith('/') === true;

it.skipIf(!isolated)('serializes owner settings and returns only current tenant consent to authenticated Core', async () => {
  const admin = new Pool({ host: process.env.DB_HOST, database: process.env.DB_NAME, port: Number(process.env.DB_PORT) });
  const userId = randomUUID();
  const orgId = randomUUID();
  const other = randomUUID();
  const read = (id: number, secret = 'test') => GET(new Request('http://localhost', {
    headers: { 'x-internal-service-key': secret },
  }), { params: Promise.resolve({ organizationId: String(id) }) });
  setInternalAuthSecretForTests('test');
  try {
    const ids = [];
    for (const identity of [orgId, other]) {
      const { rows: [row] } = await admin.query(
        'INSERT INTO organizations(user_id,business_name,clerk_org_id,business_category_id) VALUES ($1,\'Test\',$2,\'other_services\') RETURNING id',
        [identity === orgId ? userId : randomUUID(), identity],
      );
      ids.push(row.id);
      await admin.query('INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES ($1,$2,\'owner\')', [row.id, userId]);
    }
    const [id, peer] = ids;

    expect((await read(id, 'wrong')).status).toBe(401);
    expect((await read(-1)).status).toBe(422);

    auth.mockResolvedValue({ userId, orgId });
    const original = await loadSpeechSettings();

    expect(original).toEqual({ organizationId: id, incoming: false, outgoing: false, defaultAudio: false, language: 'en', voice: 'british-1', revision: null, attachments: false });

    const change = { ...original, incoming: true };

    expect(await saveSpeechSettings({ ...change, provider: 'other' })).toBeNull();
    expect(await saveSpeechSettings({ ...change, incoming: 'true' })).toBeNull();

    auth.mockResolvedValue({ userId, orgId: other });

    expect(await saveSpeechSettings(change)).toBeNull();

    auth.mockResolvedValue({ userId, orgId });
    const results = await Promise.all([saveSpeechSettings(change), saveSpeechSettings(change)]);

    expect(results.filter(Boolean)).toHaveLength(1);

    const saved = results.find(Boolean);
    const response = await read(id);

    expect(response.headers.get('cache-control')).toContain('no-store');
    expect((await response.json()).data).toEqual({ ...saved, incoming: true, language: 'en' });
    expect((await (await read(peer)).json()).data.incoming).toBe(false);
    expect(await saveSpeechSettings({ ...saved, incoming: false })).toMatchObject({ incoming: false });
    expect(await saveSpeechSettings(saved)).toBeNull();

    const off = await loadSpeechSettings();
    for (const invalid of [{ defaultAudio: true }, { voice: 'external' }, { language: 'fr' }]) {
      expect(await saveSpeechSettings({ ...off, ...invalid })).toBeNull();
    }
    const output = await saveSpeechSettings({ ...off, outgoing: true, defaultAudio: true, voice: 'british-2' });

    expect(output).toMatchObject({ incoming: false, outgoing: true, defaultAudio: true, voice: 'british-2' });
    expect((await (await read(id)).json()).data).toEqual(output);
    expect(await saveSpeechSettings(off)).toBeNull();

    const disabled = await saveSpeechSettings({ ...output, outgoing: false, defaultAudio: false });

    expect(disabled).toMatchObject({ outgoing: false, defaultAudio: false });

    await admin.query('UPDATE organization_members SET role=\'member\' WHERE organization_id=$1', [id]);

    expect(await loadSpeechSettings()).toBeNull();
    expect(await saveSpeechSettings({ ...disabled, incoming: true })).toBeNull();
    expect((await (await read(id)).json()).data.incoming).toBe(false);
  } finally {
    resetInternalAuthForTests();
    await admin.query('DELETE FROM organizations WHERE clerk_org_id = ANY($1)', [[orgId, other]]);
    await admin.end();
  }
});

it.skipIf(!isolated)('keeps saved spoken-reply values when voice intake and files change', async () => {
  const admin = new Pool({ host: process.env.DB_HOST, database: process.env.DB_NAME, port: Number(process.env.DB_PORT) });
  const userId = randomUUID();
  const orgId = randomUUID();
  try {
    const { rows: [row] } = await admin.query(
      'INSERT INTO organizations(user_id,business_name,clerk_org_id,business_category_id) VALUES ($1,\'Test\',$2,\'other_services\') RETURNING id',
      [userId, orgId],
    );
    await admin.query('INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES ($1,$2,\'owner\')', [row.id, userId]);
    auth.mockResolvedValue({ userId, orgId });
    const earlier = await saveSpeechSettings({
      ...await loadSpeechSettings(),
      outgoing: true,
      defaultAudio: true,
      voice: 'british-2',
    });
    const spoken = { outgoing: true, defaultAudio: true, language: 'en', voice: 'british-2' };

    expect(earlier).toMatchObject(spoken);

    const changed = await saveSpeechSettings({ ...await loadSpeechSettings(), incoming: true });

    expect(changed).toMatchObject({ ...spoken, incoming: true });

    await saveSpeechSettings({ ...await loadSpeechSettings(), attachments: true });

    expect(await loadSpeechSettings()).toMatchObject({ ...spoken, incoming: true, attachments: true });
  } finally {
    await admin.query('DELETE FROM organizations WHERE clerk_org_id=$1', [orgId]);
    await admin.end();
  }
});

// ADR-012 5D: a save loaded before offboarding must not switch uploads back on.
it.skipIf(!isolated)('refuses a settings save loaded before the tenant was offboarded, with or without a stored row', async () => {
  const admin = new Pool({ host: process.env.DB_HOST, database: process.env.DB_NAME, port: Number(process.env.DB_PORT) });
  const userId = randomUUID();
  const orgId = randomUUID();
  try {
    const { rows: [row] } = await admin.query(
      'INSERT INTO organizations(user_id,business_name,clerk_org_id,business_category_id) VALUES ($1,\'Test\',$2,\'other_services\') RETURNING id',
      [userId, orgId],
    );
    await admin.query('INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES ($1,$2,\'owner\')', [row.id, userId]);
    auth.mockResolvedValue({ userId, orgId });
    const unsaved = await loadSpeechSettings();

    expect(unsaved).toMatchObject({ revision: null });

    await offboardAttachments(row.id, orgId);

    expect(await saveSpeechSettings({ ...unsaved, attachments: true })).toBeNull();

    const current = await loadSpeechSettings();

    expect(current).toMatchObject({ attachments: false });

    const saved = await saveSpeechSettings({ ...current, attachments: true });

    expect(saved).toMatchObject({ attachments: true });

    await offboardAttachments(row.id, orgId);

    expect(await saveSpeechSettings({ ...saved, incoming: true })).toBeNull();
    expect(await loadSpeechSettings()).toMatchObject({ attachments: false, incoming: false });
  } finally {
    await admin.query('DELETE FROM organizations WHERE clerk_org_id=$1', [orgId]);
    await admin.end();
  }
});
