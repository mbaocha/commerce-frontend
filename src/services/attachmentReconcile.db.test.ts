import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { connection } from '@/libs/DB';
import { finishDeletion } from '@/services/attachmentDeletion';
import { initStorage, reconcileAttachments } from '@/services/attachmentReconcile';
import { purge } from '@/services/attachmentStorage';
import { issueVisitor } from '@/services/chatAdmission';
import { admitUpload, removeAttachment, storeUpload, visitorGrant } from '@/services/chatAttachments';

import { memory } from '../../tests/support/attachmentStore';

// Only the storage child is replaced; the storage match, `purge` and every query run unchanged.
vi.mock('@/utils/storage', async original => ({
  ...await original<typeof import('@/utils/storage')>(),
  attachmentObject: (await import('../../tests/support/attachmentStore')).memory.object,
}));

// ADR-012 5C.1 (MM-A14): expiry, deletion, orphans and the single delete gate.
const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && process.env.DB_NAME === 'dialogcart_test_chat' && process.env.DB_HOST?.startsWith('/');

const policy = { unsent_seconds: 600, retention_seconds: 86400, anonymous: { enabled: true, files: 5, bytes: 15_728_640 } };
const HOUR = 3_600_000;

async function participant() {
  const installation = randomUUID();
  const origin = `https://${installation}.example.org`;
  await connection.query('INSERT INTO chat_installations (organization_id,id,origin,enabled,verified_at) VALUES (1,$1,$2,true,now()-interval \'1 hour\')', [installation, origin]);
  const who = (await issueVisitor({ installation, origin }, true))!;
  return { installation, grant: (await visitorGrant({ installation, origin, token: who.token }))! };
}

// A one-page PDF, its text object included: two keys per row.
function pdf(text = 'x') {
  const content = `BT /F1 6 Tf 1 0 0 1 10 700 Tm (${text}) Tj ET`;
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Count 1 /Kids [4 0 R] >>', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>', `<< /Length ${content.length} >>\nstream\n${content}\nendstream`];
  let body = '%PDF-1.7\n';
  const offsets = objects.map((value, i) => {
    const at = body.length;
    body += `${i + 1} 0 obj\n${value}\nendobj\n`;
    return at;
  });
  const start = body.length;
  body += `xref\n0 6\n0000000000 65535 f \n${offsets.map(at => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

type Who = Awaited<ReturnType<typeof participant>>;
const put = (who: Who, upload = randomUUID()) => storeUpload(who.grant, async () => who.grant, upload, 'application/pdf', pdf());
async function add(who: Who) {
  const outcome = await put(who) as { body: { id: string } };
  return outcome.body.id;
}
const row = async (id: string) => (await connection.query('SELECT * FROM chat_attachments WHERE id=$1', [id])).rows[0];
const keys = async (id: string) => {
  const found = await row(id);
  return [found.object_key, found.text_key] as string[];
};
const held = async (id: string) => (await keys(id)).filter(key => memory.objects.has(key)).length;
const due = (id: string) => connection.query('UPDATE chat_attachments SET expires_at=clock_timestamp() - interval \'1 s\' WHERE id=$1', [id]);
const windowPassed = (id: string) => connection.query('UPDATE chat_attachments SET last_put_at=clock_timestamp() - interval \'16 minutes\' WHERE id=$1', [id]);
const stray = (modified = Date.now() - 2 * HOUR) => {
  const key = `attachments/1/${randomUUID()}`;
  memory.write(key, Buffer.from('stray'), 'application/pdf', modified);
  return key;
};

let coreUp = true;
let commands: any[] = [];
const record = (bucket: string, environment = 'test') => connection.query(`INSERT INTO chat_attachment_storage (bucket, environment) VALUES ($1,$2)
  ON CONFLICT (singleton) DO UPDATE SET bucket=excluded.bucket, environment=excluded.environment`, [bucket, environment]);
const recorded = async () => (await connection.query('SELECT bucket, environment FROM chat_attachment_storage')).rows[0];

describe.skipIf(!isolated)('attachment deletion and reconciliation', () => {
  beforeEach(async () => {
    memory.reset();
    coreUp = true;
    commands = [];
    vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
    vi.stubEnv('DIALOGCART_CUSTOMER_ATTACHMENTS', '1');
    vi.stubEnv('DIALOGCART_ATTACHMENT_POLICY', JSON.stringify(policy));
    for (const [name, value] of Object.entries({ ENDPOINT: 'http://127.0.0.1:9', REGION: 'r', BUCKET: 'files', ENVIRONMENT: 'test', ACCESS_KEY_ID: 'run', SECRET_ACCESS_KEY: 's', CLEANUP_ACCESS_KEY_ID: 'clean', CLEANUP_SECRET_ACCESS_KEY: 's' })) {
      vi.stubEnv(`ATTACHMENT_S3_${name}`, value);
    }
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      commands.push(JSON.parse(String(init.body)));
      return coreUp ? Response.json({ deleted: true }) : new Response(null, { status: 503 });
    }));
    await connection.query('DELETE FROM chat_attachments');
    await record('files');
    await connection.query(`INSERT INTO organization_speech_settings (organization_id,attachments) VALUES (1,true)
      ON CONFLICT (organization_id) DO UPDATE SET attachments=true`);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('expires unsent and bound files: intent, then Core, then purge, and nothing is purged without Core', async () => {
    const who = await participant();
    const [unsent, bound, live] = [await add(who), await add(who), await add(who)];
    await connection.query('UPDATE chat_attachments SET bound_ordinal=1 WHERE id=$1', [bound]);
    await due(unsent);
    await due(bound);
    coreUp = false;

    expect(await reconcileAttachments()).toMatchObject({ matched: true, expired: 2, deleted: 0, uncertain: 2 });
    expect(await row(unsent)).toMatchObject({ delete_reason: 'expired', core_deleted_at: null, purged_at: null });
    expect([await held(unsent), await held(bound)]).toEqual([2, 2]);
    expect(memory.count('remove')).toBe(0);

    coreUp = true;
    commands = [];
    memory.onRemove = () => {
      // Core had confirmed before this delete call.
      expect(commands.length).toBeGreaterThan(0);
    };

    expect(await reconcileAttachments()).toMatchObject({ expired: 0, deleted: 2, uncertain: 0 });
    expect(commands.map(command => command.reason)).toEqual(['expired', 'expired']);
    expect([await held(unsent), await held(bound), await held(live)]).toEqual([0, 0, 2]);
    expect(await row(unsent)).toMatchObject({ core_deleted_at: expect.any(Date), purged_at: expect.any(Date) });
  });

  it('reports uncertain, not deleted, when a version survives the purge', async () => {
    const who = await participant();
    const id = await add(who);
    memory.onRemove = () => true;
    await removeAttachment(who.grant, id);

    expect(await finishDeletion(1, id)).toBe('uncertain');
    expect(await row(id)).toMatchObject({ purged_at: null });

    memory.onRemove = undefined;

    expect(await finishDeletion(1, id)).toBe('deleted');
  });

  it('removes every version, over listing pages', async () => {
    const who = await participant();
    const id = await add(who);
    const [object] = await keys(id);
    for (let i = 0; i < 4; i++) {
      memory.write(object!, Buffer.from(`${i}`));
    }
    memory.pageSize = 2;

    expect(await removeAttachment(who.grant, id)).toBe('removed');
    expect(memory.objects.size).toBe(0);
  });

  it.each([
    ['another bucket is configured', () => vi.stubEnv('ATTACHMENT_S3_BUCKET', 'elsewhere')],
    ['another environment is configured', () => vi.stubEnv('ATTACHMENT_S3_ENVIRONMENT', 'staging')],
    ['there is no record', () => connection.query('DELETE FROM chat_attachment_storage')],
    ['the database is empty but the bucket is not', async () => {
      await connection.query('DELETE FROM chat_attachments');
      await connection.query('DELETE FROM chat_attachment_storage');
    }],
    ['the record query fails', () => {
      const query = connection.query.bind(connection);
      vi.spyOn(connection, 'query').mockImplementation(((text: string, values?: unknown[]) =>
        String(text).includes('FROM chat_attachment_storage') ? Promise.reject(new Error('unavailable')) : query(text, values as any[])) as never);
    }],
  ] as [string, () => unknown][])('issues no delete call when %s', async (name, mismatch) => {
    const who = await participant();
    const [removed, erased, finished, live] = [await add(who), await add(who), await add(who), await add(who)];
    await removeAttachment(who.grant, finished);
    // A version under a deleted row (sweep), an old key without a row (sweep), and an erased row.
    memory.write((await keys(finished))[0]!, Buffer.from('late'), 'application/pdf', Date.now() - 2 * HOUR);
    const orphan = stray();
    await connection.query('UPDATE chat_attachments SET delete_reason=\'erasure\', delete_requested_at=clock_timestamp() WHERE id=$1', [erased]);
    const objectKeys = [...await keys(removed), ...await keys(live)];
    memory.calls.length = 0;
    const before = memory.snapshot();
    await mismatch();
    const lines: string[] = [];

    if (name !== 'the database is empty but the bucket is not') {
      expect(await removeAttachment(who.grant, removed)).toBe('removed');
      expect(await finishDeletion(1, erased)).toBe('uncertain');
    }
    for (const key of [orphan, ...objectKeys]) {
      expect(await purge(key)).toBe('uncertain');
    }
    const result = await reconcileAttachments({}, line => lines.push(line));

    expect(result).toMatchObject({ matched: false, deleted: 0, orphans: 0 });
    expect(lines).toHaveLength(1);
    expect(memory.count('remove')).toBe(0);
    expect(memory.snapshot()).toBe(before);

    if (name !== 'the database is empty but the bucket is not') {
      expect(result.erasure_outstanding).toBe(1);
      expect(await row(removed)).toMatchObject({ core_deleted_at: expect.any(Date), purged_at: null });
      expect(await row(erased)).toMatchObject({ core_deleted_at: expect.any(Date), purged_at: null });
    }

    // Uploads are unavailable too.
    expect(await admitUpload(who.grant, who.installation)).toEqual({ status: 503 });
  });

  it('sweeps versions under deleted rows at any age and old keys without a row, keeping young ones', async () => {
    const who = await participant();
    const [gone, live] = [await add(who), await add(who)];
    await removeAttachment(who.grant, gone);
    memory.write((await keys(gone))[1]!, Buffer.from('late'));
    const old = stray();
    const young = stray(Date.now() - 60_000);
    memory.pageSize = 1;

    expect(await reconcileAttachments()).toMatchObject({ orphans: 2 });
    expect(await held(gone)).toBe(0);
    expect(await held(live)).toBe(2);
    expect(memory.objects.has(old)).toBe(false);
    expect(memory.objects.has(young)).toBe(true);
  });

  it('bounds successful purges only, so live and failing keys never starve later orphans', async () => {
    const who = await participant();
    await add(who);
    await add(who);
    const orphans = Array.from({ length: 3 }, () => stray()).sort();
    // The first orphan in listing order fails to purge.
    memory.onRemove = key => key === orphans[0];
    memory.pageSize = 2;

    expect(await reconcileAttachments({ limit: 1 })).toMatchObject({ orphans: 1 });
    expect(await reconcileAttachments({ limit: 1 })).toMatchObject({ orphans: 1 });
    expect(orphans.map(key => memory.objects.has(key))).toEqual([true, false, false]);
  });

  // A put that the uploader never saw confirmed can still land after everything else is done.
  it.each([
    ['the uploader died during its only put', 1, 0],
    ['a first put timed out before a successful retry', 2, 1],
  ])('waits out the put window when %s', async (_, started, confirmed) => {
    const who = await participant();
    const id = await add(who);
    const [object] = await keys(id);
    await connection.query('UPDATE chat_attachments SET puts_started=$2, puts_confirmed=$3, last_put_at=clock_timestamp() WHERE id=$1', [id, started, confirmed]);
    await removeAttachment(who.grant, id);

    expect(await held(id)).toBe(0);
    expect(await finishDeletion(1, id)).toBe('pending');

    memory.write(object!, Buffer.from('late'));

    expect(await reconcileAttachments()).toMatchObject({ pending: 1, deleted: 0 });
    expect(await held(id)).toBe(0);
    expect(await row(id)).toMatchObject({ purged_at: null });

    await windowPassed(id);

    expect(await reconcileAttachments()).toMatchObject({ deleted: 1 });

    // Even a later stray version is swept.
    memory.write(object!, Buffer.from('later'));
    await reconcileAttachments();

    expect(await held(id)).toBe(0);
  });

  it('records a failed put as unconfirmed, and a retry after minute 15 reopens the window', async () => {
    const who = await participant();
    const upload = randomUUID();
    memory.onPut = () => {
      throw new Error('timed out');
    };

    await expect(put(who, upload)).rejects.toThrow();

    const id = (await connection.query('SELECT id FROM chat_attachments')).rows[0].id;
    await windowPassed(id);

    // The retry starts its own attempt and dies too.
    await expect(put(who, upload)).rejects.toThrow();

    await removeAttachment(who.grant, id);

    expect(await row(id)).toMatchObject({ puts_started: 2, puts_confirmed: 0, purged_at: null });
    expect(await finishDeletion(1, id)).toBe('pending');
  });

  it('refuses to start a put after delete intent', async () => {
    const who = await participant();
    const upload = randomUUID();
    memory.onPut = () => {
      throw new Error('timed out');
    };

    await expect(put(who, upload)).rejects.toThrow();

    memory.onPut = undefined;
    const id = (await connection.query('SELECT id FROM chat_attachments')).rows[0].id;
    // The intent lands after the retry has read the row, before its attempt is recorded.
    const real = connection.query.bind(connection);
    vi.spyOn(connection, 'query').mockImplementation((async (text: string, values?: unknown[]) => {
      if (String(text).includes('SET puts_started')) {
        await real('UPDATE chat_attachments SET delete_reason=\'removed\', delete_requested_at=clock_timestamp() WHERE id=$1', [id]);
      }
      return real(text, values as any[]);
    }) as never);
    memory.calls.length = 0;

    expect(await put(who, upload)).toEqual({ status: 200, body: { rejected: 'removed' } });
    expect(memory.count('put')).toBe(0);
    expect(await row(id)).toMatchObject({ puts_started: 1 });
  });

  it('purges what an upload writes while reconciliation expires it', async () => {
    const who = await participant();
    let release!: () => void;
    let started!: () => void;
    const putting = new Promise<void>(resolve => started = resolve);
    memory.onPut = () => new Promise<void>((resolve) => {
      release = resolve;
      started();
    });
    const uploading = put(who);
    await putting;
    const id = (await connection.query('SELECT id FROM chat_attachments')).rows[0].id;
    await connection.query('UPDATE chat_attachments SET expires_at=clock_timestamp(), created_at=clock_timestamp()-interval \'20 minutes\' WHERE id=$1', [id]);

    expect(await reconcileAttachments()).toMatchObject({ expired: 1, pending: 1 });

    memory.onPut = undefined;
    release();

    expect(await uploading).toEqual({ status: 200, body: { rejected: 'removed' } });
    expect(await held(id)).toBe(0);
    expect(await row(id)).toMatchObject({ state: 'received', puts_confirmed: 1, purged_at: expect.any(Date) });
  });

  it('keeps a young unstored row for 15 minutes after expiry', async () => {
    const who = await participant();
    memory.onPut = () => {
      throw new Error('timed out');
    };

    await expect(put(who)).rejects.toThrow();

    await connection.query('UPDATE chat_attachments SET expires_at=clock_timestamp()');

    expect(await reconcileAttachments()).toMatchObject({ expired: 0 });

    await connection.query('UPDATE chat_attachments SET created_at=clock_timestamp()-interval \'16 minutes\'');

    expect(await reconcileAttachments()).toMatchObject({ expired: 1 });
  });

  it('counts erasure as outstanding until Core and the purge both confirm', async () => {
    const who = await participant();
    await add(who);
    await connection.query('UPDATE chat_attachments SET delete_reason=\'erasure\', delete_requested_at=clock_timestamp()');
    coreUp = false;

    expect(await reconcileAttachments()).toMatchObject({ erasure_outstanding: 1 });

    coreUp = true;

    expect(await reconcileAttachments()).toMatchObject({ erasure_outstanding: 0, deleted: 1 });
  });

  describe('--init-storage', () => {
    beforeEach(() => connection.query('DELETE FROM chat_attachment_storage'));

    it('refuses uploads until it has run, and can be rerun after an interrupted run', async () => {
      const who = await participant();

      expect(await admitUpload(who.grant, who.installation)).toEqual({ status: 503 });

      const real = connection.query.bind(connection);
      vi.spyOn(connection, 'query').mockImplementation((async (text: string, values?: unknown[]) => {
        if (String(text).startsWith('INSERT INTO chat_attachment_storage')) {
          throw new Error('interrupted');
        }
        return real(text, values as any[]);
      }) as never);

      await expect(initStorage(false)).rejects.toThrow('interrupted');
      expect(await recorded()).toBeUndefined();

      vi.restoreAllMocks();

      expect(await initStorage(false)).toBe('recorded');
      expect(await initStorage(false)).toBe('unchanged');
      expect(await recorded()).toEqual({ bucket: 'files', environment: 'test' });
      expect(await admitUpload(who.grant, who.installation)).toBeNull();
    });

    it('refuses a populated bucket or another record without --adopt, as after a restore from before init', async () => {
      stray();

      await expect(initStorage(false)).rejects.toThrow('--adopt');
      expect(await recorded()).toBeUndefined();
      expect(await initStorage(true)).toBe('adopted');

      await record('previous');

      await expect(initStorage(false)).rejects.toThrow('different');
    });

    it('does not adopt over a different record while a purge is unfinished', async () => {
      await record('files');
      const who = await participant();
      await add(who);
      await connection.query('UPDATE chat_attachments SET delete_reason=\'removed\', delete_requested_at=clock_timestamp()');
      vi.stubEnv('ATTACHMENT_S3_BUCKET', 'new-bucket');

      await expect(initStorage(true)).rejects.toThrow('Unfinished');
      expect(await recorded()).toEqual({ bucket: 'files', environment: 'test' });

      await connection.query('UPDATE chat_attachments SET core_deleted_at=clock_timestamp(), purged_at=clock_timestamp()');

      expect(await initStorage(true)).toBe('adopted');
      expect(await recorded()).toEqual({ bucket: 'new-bucket', environment: 'test' });
    });
  });
});
