import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => vi.fn());
vi.mock('@clerk/nextjs/server', () => ({ auth }));
vi.mock('@/services/serviceCatalogueIndex', () => ({ refreshServiceIndex: vi.fn() }));

const runDirectory = process.env.BOOKING_RUN_DIR;
const socket = runDirectory && join(runDirectory, 'pgsock');
const isolated = Boolean(socket) && process.env.DB_NAME === 'dcart'
  && process.env.DB_HOST === socket && Boolean(process.env.DB_PORT);
const actors = new AsyncLocalStorage<{ userId: string; orgId: string }>();
const actor = (orgId: string, userId: string) => ({ orgId, userId });
const head = randomUUID();
const first = actor(`clerk-owner-${head}`, `owner-${head}`);
const second = actor(`clerk-peer-${head}`, `peer-${head}`);
const schedulingOwner = actor(`clerk-scheduling-${head}`, `owner-scheduling-${head}`);
// Every validation or publication starts Python validator processes, so tests that chain many of them
// outlast the 5 s default (measured: up to 10 s with a compiled validator, 16 s without).
const manyValidations = { timeout: 30_000 };
const draft = {
  schema_version: 1,
  entities: { booking_note: { type: 'text', role: 'booking_subject' } },
  service_overrides: {},
};

describe.skipIf(!isolated)('owner booking requirements at the database boundary', () => {
  let admin: Pool;
  let connection: typeof import('@/libs/DB').connection;
  let actions: typeof import('./booking-requirements');
  let loadServices: typeof import('./services').loadServices;
  let saveServices: typeof import('./services').saveServices;
  let firstId: number;
  let secondId: number;
  let schedulingId: number;

  beforeAll(async () => {
    admin = new Pool({ host: socket, port: Number(process.env.DB_PORT), database: 'dcart' });
    const target = await admin.query('SHOW data_directory');

    expect(target.rows[0].data_directory).toBe(join(runDirectory!, 'postgres'));

    ({ connection } = await import('@/libs/DB'));
    ({ loadServices, saveServices } = await import('./services'));
    for (const identity of [first, second, schedulingOwner]) {
      const response = await admin.query(
        'INSERT INTO organizations (user_id, business_name, clerk_org_id, business_category_id) VALUES ($1, $2, $3, $4) RETURNING id',
        [identity.userId, 'Synthetic publication action', identity.orgId, 'other_services'],
      );
      const id = response.rows[0].id;
      if (identity === first) {
        firstId = id;
      } else if (identity === second) {
        secondId = id;
      } else {
        schedulingId = id;
      }
      await admin.query(
        'INSERT INTO organization_members (organization_id, clerk_user_id, role) VALUES ($1, $2, $3)',
        [id, identity.userId, 'owner'],
      );
      await admin.query(
        'INSERT INTO catalog_items (organization_id,type,name) VALUES ($1,\'service\',\'Fixture consultation\')',
        [id],
      );
      await admin.query(
        'INSERT INTO staff (organization_id,name,role) VALUES ($1,\'Fixture staff\',\'provider\')',
        [id],
      );
    }
    await admin.query(
      'INSERT INTO organization_members (organization_id,clerk_user_id,role) VALUES ($1,$2,\'member\')',
      [firstId, second.userId],
    );
    auth.mockImplementation(() => actors.getStore() ?? {});
    actions = await import('./booking-requirements');
  });

  // A publication runs the Core validator processes before it opens the commit transaction, so the
  // time to reach the row lock depends on the host. Wait for the observed lock, stop as soon as the
  // attempt settles without one, and give up at the validator's own per-process limit.
  async function waitForCommitLock(attempt: Promise<unknown>) {
    const settled: { outcome?: string } = {};
    attempt.then(
      (result) => {
        settled.outcome = `it returned ${JSON.stringify(result)}`;
      },
      (error) => {
        settled.outcome = `it threw ${String(error)}`;
      },
    );
    const deadline = Date.now() + 15_000;
    while (settled.outcome === undefined && Date.now() < deadline) {
      const activity = await admin.query(
        'SELECT 1 FROM pg_stat_activity WHERE usename=$1 AND wait_event_type=\'Lock\' AND query LIKE \'%lock_owner_entity_publication%\'',
        [process.env.DB_USER],
      );
      if (activity.rowCount) {
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    throw new Error(`Owner action did not reach the competing commit lock: ${settled.outcome ?? 'still running'}.`);
  }

  afterAll(async () => {
    if (admin) {
      await admin.query('DELETE FROM organizations WHERE id = ANY($1)', [[firstId, secondId, schedulingId].filter(Boolean)]);
      await admin.end();
    }
    await connection?.end();
  });

  it('requires the owner of the active Clerk tenant and keeps direct DML unavailable', async () => {
    expect(await actions.readBookingRequirements()).toMatchObject({ ok: false, code: 'forbidden' });
    expect(await actors.run(actor(first.orgId, second.userId), actions.readBookingRequirements))
      .toMatchObject({ ok: false, code: 'forbidden' });
    expect(await actors.run(actor(second.orgId, first.userId), () => actions.publishBookingRequirements(draft, null)))
      .toMatchObject({ ok: false, code: 'forbidden' });

    for (const sql of [
      'INSERT INTO organization_entity_publications (organization_id, revision) SELECT id, gen_random_uuid() FROM organizations WHERE false',
      'UPDATE organization_entity_publications SET entity_configuration = NULL WHERE false',
      'DELETE FROM organization_entity_publications WHERE false',
    ]) {
      await expect(connection.query(sql)).rejects.toMatchObject({ code: '42501' });
    }
    const role = await connection.connect();
    try {
      await role.query('BEGIN');

      await expect(role.query('TRUNCATE organization_entity_publications')).rejects.toMatchObject({ code: '42501' });

      await role.query('ROLLBACK');
      await role.query('BEGIN');

      await expect(role.query('SET LOCAL ROLE dcart_publication_owner')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await role.query('ROLLBACK');
      role.release();
    }
    const denied = await connection.query(
      'SELECT lock_owner_entity_publication($1,$2,$3,true) AS authorized',
      [firstId, second.userId, first.orgId],
    );

    expect(denied.rows[0].authorized).toBe(false);
  });

  it('validates without writing, serializes competing owners and preserves a removal token', async () => {
    const read = () => actors.run(first, actions.readBookingRequirements);

    expect(await read()).toMatchObject({ ok: true, data: { revision: null } });
    expect(await actors.run(first, () => actions.validateBookingRequirements(draft, null))).toMatchObject({ ok: true });
    expect(await read()).toMatchObject({ ok: true, data: { revision: null } });

    const attempts = await actors.run(first, () => Promise.all([
      actions.publishBookingRequirements(draft, null),
      actions.publishBookingRequirements({ ...draft, entities: {} }, null),
    ]));

    expect(attempts.filter(result => result.ok)).toHaveLength(1);
    expect(attempts.find(result => !result.ok)).toMatchObject({ code: 'stale' });

    const published = await read();

    expect(published).toMatchObject({ ok: true, data: { organization_id: firstId } });

    if (!published.ok || !published.data.revision) {
      throw new Error('Publication did not persist');
    }
    const revision = published.data.revision;

    expect(published.data.entity_configuration).toEqual({
      ...(attempts[0].ok ? draft : { ...draft, entities: {} }),
      revision,
    });
    expect(await actors.run(second, actions.readBookingRequirements))
      .toMatchObject({ ok: true, data: { organization_id: secondId, revision: null } });

    const removal = await actors.run(first, () => actions.removeBookingRequirements(revision));

    expect(removal).toMatchObject({ ok: true });
    expect(await actors.run(first, () => actions.publishBookingRequirements(draft, revision)))
      .toMatchObject({ ok: false, code: 'stale' });
    expect(await read()).toMatchObject({ ok: true, data: { entity_configuration: null } });

    if (!removal.ok) {
      throw new Error('Removal did not persist');
    }

    expect(await actors.run(first, () => actions.publishBookingRequirements(draft, removal.data.revision)))
      .toMatchObject({ ok: true });
  });

  it('publishes service operations with the validated revision and preserves omissions', manyValidations, async () => {
    const read = () => actors.run(first, actions.readBookingRequirements);
    const initial = await read();
    if (!initial.ok) {
      throw new Error('Owner could not inspect the publication');
    }
    const original = initial.data.revision;
    const query = 'SELECT id,config FROM catalog_items WHERE organization_id=$1 ORDER BY id';
    const service = async () => (await connection.query(query, [firstId])).rows[0];
    const id = (await service()).id;
    const foreign = (await connection.query(query, [secondId])).rows[0].id;
    const retired = (await admin.query(
      'INSERT INTO catalog_items(organization_id,type,name,is_active) VALUES ($1,\'service\',\'Retired\',false) RETURNING id',
      [firstId],
    )).rows[0].id;
    const mode = { service_id: id, completion_operation: 'information' };
    const publish = (changes: unknown, revision = original) =>
      actors.run(first, () => actions.publishBookingRequirements(draft, revision, changes));

    expect(await actors.run(actor(first.orgId, second.userId), () =>
      actions.publishBookingRequirements(draft, original, [mode]))).toMatchObject({ ok: false, code: 'forbidden' });

    for (const invalid of [
      [mode, mode],
      [mode, { ...mode, service_id: foreign }],
      [{ ...mode, service_id: retired }],
      [{ ...mode, service_id: 2147483647 }],
      [{ ...mode, completion_operation: 'unsupported' }],
      [{ ...mode, completion_operation: null }],
    ]) {
      expect(await publish(invalid)).toMatchObject({ ok: false, code: 'invalid' });
    }

    expect(await read()).toEqual(initial);
    expect((await service()).config).not.toHaveProperty('completionOperation');

    const malformed = (await admin.query(
      'INSERT INTO catalog_items(organization_id,type,name,config) VALUES ($1,\'service\',\'Invalid\',\'[]\') RETURNING id',
      [firstId],
    )).rows[0].id;
    try {
      expect(await publish([mode, { ...mode, service_id: malformed }])).toMatchObject({ ok: false, code: 'changed' });
      expect(await read()).toEqual(initial);
      expect((await service()).config).not.toHaveProperty('completionOperation');
    } finally {
      await admin.query('DELETE FROM catalog_items WHERE id=$1 AND organization_id=$2', [malformed, firstId]);
    }
    const written = await publish([mode]);
    if (!written.ok) {
      throw new Error(written.message);
    }
    const revision = written.data.revision;

    expect(revision).not.toBe(original);
    expect(await read()).toMatchObject({ data: { revision, entity_configuration: { ...draft, revision } } });
    expect((await service()).config.completionOperation).toBe('information');

    const scheduled = { ...mode, completion_operation: 'appointment' };

    expect(await publish([scheduled])).toMatchObject({ ok: false, code: 'stale' });

    const edited = await publish(undefined, revision);
    if (!edited.ok) {
      throw new Error(edited.message);
    }
    const removed = await actors.run(first, () => actions.removeBookingRequirements(edited.data.revision));
    if (!removed.ok) {
      throw new Error(removed.message);
    }

    expect((await service()).config.completionOperation).toBe('information');
    expect(await publish([scheduled], removed.data.revision)).toMatchObject({ ok: true });
    expect((await service()).config.completionOperation).toBe('appointment');
  });

  it('rejects malformed versions in both the owner function and the table without advancing revision', async () => {
    const read = () => actors.run(first, actions.readBookingRequirements);
    // The table check only runs for a matched row, so the UPDATE below needs one even when run alone.
    await admin.query(
      'INSERT INTO organization_entity_publications (organization_id,revision) VALUES ($1,gen_random_uuid()) ON CONFLICT DO NOTHING',
      [firstId],
    );
    const before = await read();
    if (!before.ok) {
      throw new Error(before.message);
    }
    for (const version of [undefined, '2', 5, null, true]) {
      const revision = randomUUID();
      const document = JSON.stringify({ ...draft, revision, schema_version: version });
      const result = await connection.query(
        'SELECT public.commit_owner_entity_publication($1,$2,$3,$4,$5,$6) AS status',
        [firstId, first.userId, first.orgId, before.data.revision, revision, document],
      );

      expect(result.rows[0].status).toBe('invalid');
      await expect(admin.query(
        'UPDATE organization_entity_publications SET revision=$2, entity_configuration=$3 WHERE organization_id=$1',
        [firstId, revision, document],
      )).rejects.toMatchObject({ code: '23514', constraint: 'organization_entity_publications_document_check' });
      expect(await read()).toEqual(before);
    }
  });

  it('requires explicit awareness of the current typed document across edits and rollback', manyValidations, async () => {
    const read = () => actors.run(first, actions.readBookingRequirements);
    const initial = await read();
    if (!initial.ok) {
      throw new Error('Read failed');
    }
    const id = (await connection.query(
      'SELECT id FROM catalog_items WHERE organization_id=$1 ORDER BY id',
      [firstId],
    )).rows[0].id;
    const typed = {
      schema_version: 2,
      entities: { budget: { type: 'money', currency: 'GBP', applicable: false } },
      service_overrides: { [id]: { budget: { applicable: true, required: true } } },
    };
    const on = [{ service_id: id, completion_operation: 'information' }];
    const off = [{ service_id: id, completion_operation: 'appointment' }];
    const owner = <T>(work: () => Promise<T>) => actors.run(first, work);
    const publish = (doc: unknown, rev: string | null, changes: unknown, version?: number) =>
      owner(() => actions.publishBookingRequirements(doc, rev, changes, version));

    expect(await publish(typed, initial.data.revision, off)).toMatchObject({ ok: false });

    for (const forged of [
      { ...draft, entities: { staff: { enabled: true } } },
      { ...draft, service_overrides: { [id]: { staff: { applicable: true } } } },
    ]) {
      expect(await publish(forged, initial.data.revision, on)).toMatchObject({ ok: false, code: 'invalid' });
    }
    const created = await publish(typed, initial.data.revision, on);
    if (!created.ok) {
      throw new Error(created.message);
    }
    const revision = created.data.revision;
    const current = await read();

    expect(current).toMatchObject({ data: { entity_configuration: { ...typed, revision } } });
    expect(await owner(actions.readBookingRequirementsEditor)).toMatchObject({
      ok: true,
      data: { entity_configuration: typed, definitions: expect.arrayContaining([
        expect.objectContaining({ name: 'budget', type: 'money', currency: 'GBP', origin: 'business' }),
      ]) },
    });
    expect(await owner(() => actions.validateBookingRequirements(draft, revision))).toMatchObject({ ok: false });
    expect(await owner(() => actions.validateBookingRequirements(typed, revision, 2))).toMatchObject({ ok: true });
    expect(await publish(draft, revision, off)).toMatchObject({ ok: false, code: 'invalid' });
    expect(await owner(() => actions.removeBookingRequirements(revision))).toMatchObject({ ok: false });
    expect(await actors.run(actor(first.orgId, second.userId), () => actions.removeBookingRequirements(revision, 2)))
      .toMatchObject({ ok: false, code: 'forbidden' });
    expect(await publish(typed, revision, off, 2)).toMatchObject({ ok: false });
    expect(await read()).toEqual(current);

    const optional = (override: Record<string, boolean>) => ({
      schema_version: 2,
      entities: {
        patient_type: { type: 'enum', role: 'booking_subject', values: [{ value: 'New patient' }, { value: 'Existing patient' }] },
        shared_service_field: { type: 'text', role: 'booking_subject', applicable: true },
      },
      service_overrides: { [id]: { shared_service_field: { applicable_when: { patient_type: ['New patient'] }, ...override } } },
    });
    const validateOptional = (override: Record<string, boolean>) =>
      owner(() => actions.validateBookingRequirements(optional(override), revision, 2));

    expect(await validateOptional({ applicable: true, activate_on_selection: true })).toMatchObject({ ok: true });
    expect(await validateOptional({ applicable: false, activate_on_selection: true })).toMatchObject({ ok: false });
    expect(await validateOptional({ applicable: false })).toMatchObject({ ok: true });
    expect(await validateOptional({})).toMatchObject({ ok: true });

    const update = await publish(typed, revision, undefined, 2);
    if (!update.ok) {
      throw new Error(update.message);
    }

    expect(await owner(() => actions.removeBookingRequirements(revision, 2))).toMatchObject({ code: 'stale' });
    await expect(admin.query(
      'UPDATE organization_entity_publications SET entity_configuration=NULL WHERE organization_id=$1',
      [firstId],
    )).rejects.toThrow('cannot replace typed');
    await expect(connection.query(
      'SELECT public.commit_owner_entity_publication($1,$2,$3,$4,gen_random_uuid(),NULL)',
      [firstId, first.userId, first.orgId, update.data.revision],
    )).rejects.toThrow('cannot replace typed');

    const restored = await publish(draft, update.data.revision, off, 2);
    if (!restored.ok) {
      throw new Error(restored.message);
    }

    expect(await read()).toMatchObject({ data: { entity_configuration: { ...draft, revision: restored.data.revision } } });

    const next = await publish(typed, restored.data.revision, on);
    if (!next.ok) {
      throw new Error(next.message);
    }
    const removed = await owner(() => actions.removeBookingRequirements(next.data.revision, 2));
    if (!removed.ok) {
      throw new Error(removed.message);
    }

    expect(removed.data.revision).not.toBe(next.data.revision);
    expect(await publish(draft, removed.data.revision, off)).toMatchObject({ ok: true });
  });

  it('publishes a channel-restricted version 4 document, refuses stale writers and rolls it back', manyValidations, async () => {
    const owner = <T>(work: () => Promise<T>) => actors.run(first, work);
    const read = () => owner(actions.readBookingRequirements);
    const initial = await read();
    if (!initial.ok) {
      throw new Error('Read failed');
    }
    const note = { type: 'text', role: 'booking_subject' };
    const restricted = {
      schema_version: 4,
      entities: {
        private_note: { ...note, channel_restricted: true },
        consent_note: { ...note, acknowledge: true },
      },
      service_overrides: {},
    };
    const acknowledged = { ...restricted, schema_version: 3, entities: { private_note: note, consent_note: restricted.entities.consent_note } };
    const unflagged = { schema_version: 2, entities: { private_note: note }, service_overrides: {} };
    const publish = async (document: unknown, revision: string | null, version?: number) => {
      const result = await owner(() => actions.publishBookingRequirements(document, revision, undefined, version));
      if (!result.ok) {
        throw new Error(result.message);
      }
      return result.data.revision;
    };

    const revision = await publish(restricted, initial.data.revision);
    const current = await read();

    expect(current).toMatchObject({ data: { entity_configuration: { ...restricted, revision } } });
    expect(await owner(actions.readBookingRequirementsEditor))
      .toMatchObject({ ok: true, data: { entity_configuration: restricted } });

    // Editors that predate version 4 declare 3, 2 or nothing and may neither replace nor remove it.
    for (const version of [3, 2, undefined]) {
      expect(await owner(() => actions.publishBookingRequirements(acknowledged, revision, undefined, version)))
        .toMatchObject({ ok: false, code: 'invalid' });
      expect(await owner(() => actions.removeBookingRequirements(revision, version)))
        .toMatchObject({ ok: false, code: 'invalid' });
    }

    expect(await owner(() => actions.publishBookingRequirements(acknowledged, initial.data.revision, undefined, 4)))
      .toMatchObject({ ok: false, code: 'stale' });
    expect(await owner(() => actions.removeBookingRequirements(initial.data.revision!, 4)))
      .toMatchObject({ ok: false, code: 'stale' });

    // The database itself refuses a writer that never declares the revision it is replacing.
    await expect(admin.query(
      'UPDATE organization_entity_publications SET entity_configuration=NULL WHERE organization_id=$1',
      [firstId],
    )).rejects.toThrow('cannot replace typed');

    const downgrade = randomUUID();
    const commit = (expected: string | null) => connection.query(
      'SELECT public.commit_owner_entity_publication($1,$2,$3,$4,$5,$6) AS status',
      [firstId, first.userId, first.orgId, expected, downgrade, JSON.stringify({ ...draft, revision: downgrade })],
    );

    await expect(commit(revision)).rejects.toThrow('cannot replace typed');
    expect((await commit(initial.data.revision)).rows[0].status).toBe('stale');
    expect(await read()).toEqual(current);

    // A lower version cannot carry the flag, so rollback means republishing without it.
    expect(await owner(() => actions.publishBookingRequirements({ ...restricted, schema_version: 3 }, revision, undefined, 4)))
      .toMatchObject({ ok: false, code: 'invalid' });

    const rolledBack = await publish(acknowledged, revision, 4);

    expect(await read()).toMatchObject({ data: { entity_configuration: { ...acknowledged, revision: rolledBack } } });
    expect(await owner(() => actions.publishBookingRequirements(restricted, rolledBack, undefined, 4)))
      .toMatchObject({ ok: false, code: 'invalid' });

    const again = await publish(restricted, rolledBack, 3);
    const lower = await publish(unflagged, again, 4);

    expect(await read()).toMatchObject({ data: { entity_configuration: { ...unflagged, revision: lower } } });

    const removed = await owner(() => actions.removeBookingRequirements(lower, 2));
    if (!removed.ok) {
      throw new Error(removed.message);
    }
    await publish(draft, removed.data.revision);
  });

  it('rejects changed catalogue, staff or ownership after validation', manyValidations, async () => {
    const current = await actors.run(first, actions.readBookingRequirements);
    if (!current.ok) {
      throw new Error('Owner could not read configuration');
    }
    const previous = current.data.revision;
    for (const change of [
      'UPDATE catalog_items SET name=\'Changed independently\' WHERE organization_id=$1',
      'UPDATE staff SET name=\'Changed independently\' WHERE organization_id=$1',
      'UPDATE organizations SET clerk_org_id=\'remapped-clerk-fixture\' WHERE id=$1',
      'UPDATE organization_members SET role=\'member\' WHERE organization_id=$1 AND role=\'owner\'',
    ]) {
      const contender = await (change.startsWith('UPDATE organization_members') ? admin : connection).connect();
      let attempt: Promise<unknown> | undefined;
      try {
        await contender.query('BEGIN');
        await contender.query('SELECT id FROM organizations WHERE id=$1 FOR UPDATE', [firstId]);
        await contender.query(change, [firstId]);
        attempt = actors.run(first, () => actions.publishBookingRequirements(draft, previous));
        await waitForCommitLock(attempt);
        if (change.startsWith('UPDATE catalog_items')) {
          const peer = await actors.run(second, () => actions.publishBookingRequirements(draft, null));

          expect(peer).toMatchObject({ ok: true });
        }
        await contender.query('COMMIT');

        expect(await attempt).toMatchObject({
          ok: false,
          code: /^UPDATE (?:catalog_items|staff)/.test(change) ? 'changed' : 'forbidden',
        });

        const persisted = await admin.query(
          'SELECT revision FROM organization_entity_publications WHERE organization_id=$1',
          [firstId],
        );

        expect(persisted.rows[0].revision).toBe(previous);

        if (change.startsWith('UPDATE organizations')) {
          await admin.query('UPDATE organizations SET clerk_org_id=$1 WHERE id=$2', [first.orgId, firstId]);
        }
      } finally {
        await contender.query('ROLLBACK');
        contender.release();
        await attempt?.catch(() => {});
      }
    }
  });

  it('withholds a validated write when the manifest becomes incompatible before commit', async () => {
    const manifest = process.env.DIALOGCART_SERVING_VALIDATOR_MANIFEST!;
    const path = join(runDirectory!, `rotating-validator-${head}.json`);
    const spec = JSON.parse(readFileSync(manifest, 'utf8'));
    writeFileSync(path, JSON.stringify(spec), { mode: 0o600 });
    const before = await actors.run(second, actions.readBookingRequirements);
    if (!before.ok) {
      throw new Error('Owner could not read configuration');
    }
    const contender = await admin.connect();
    vi.stubEnv('DIALOGCART_SERVING_VALIDATOR_MANIFEST', path);
    let attempt: Promise<unknown> | undefined;
    try {
      await contender.query('BEGIN');
      await contender.query('SELECT id FROM organizations WHERE id=$1 FOR UPDATE', [secondId]);
      attempt = actors.run(second, () => actions.publishBookingRequirements(draft, before.data.revision));
      await waitForCommitLock(attempt);

      writeFileSync(path, JSON.stringify({ ...spec, serving_artifacts: [...spec.serving_artifacts, 'f'.repeat(64)] }));
      await contender.query('COMMIT');

      expect(await attempt).toMatchObject({ ok: false, code: 'validator' });
      expect(await actors.run(second, actions.readBookingRequirements)).toEqual(before);
    } finally {
      await contender.query('ROLLBACK');
      contender.release();
      await attempt?.catch(() => {});
      vi.unstubAllEnvs();
    }
  });

  it('withholds publication when serving releases disagree', async () => {
    const manifest = process.env.DIALOGCART_SERVING_VALIDATOR_MANIFEST!;
    const incompatible = join(runDirectory!, `incompatible-validator-${head}.json`);
    const parsed = JSON.parse(readFileSync(manifest, 'utf8'));
    writeFileSync(incompatible, JSON.stringify({ ...parsed, serving_artifacts: [
      ...parsed.serving_artifacts,
      'f'.repeat(64),
    ] }), { mode: 0o600 });
    const before = await actors.run(second, actions.readBookingRequirements);
    if (!before.ok) {
      throw new Error('Owner could not read configuration');
    }
    vi.stubEnv('DIALOGCART_SERVING_VALIDATOR_MANIFEST', incompatible);
    try {
      expect(await actors.run(second, () => actions.publishBookingRequirements(draft, before.data.revision)))
        .toMatchObject({ ok: false, code: 'validator' });
      expect(await actors.run(second, actions.readBookingRequirements)).toEqual(before);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('shares pool capacity with ordinary Commerce requests and resumes both after checkout pressure', async () => {
    const before = await actors.run(second, actions.readBookingRequirements);
    if (!before.ok) {
      throw new Error('Owner could not read configuration');
    }
    const slots = await Promise.all(Array.from({ length: connection.options.max! }, () => connection.connect()));
    const publish = actors.run(second, () => actions.publishBookingRequirements(draft, before.data.revision));
    const services = actors.run(second, loadServices);
    try {
      await vi.waitFor(() => expect(connection.waitingCount).toBe(2));
    } finally {
      for (const slot of slots) {
        slot.release();
      }
    }

    expect(await publish).toMatchObject({ ok: true, data: { organization_id: secondId } });
    expect(await services).toMatchObject({ success: true, data: [{ name: 'Fixture consultation' }] });
    expect(connection.waitingCount).toBe(0);
  });

  it('keeps inherited settings immutable on edit, override and removal', async () => {
    const revision = randomUUID();
    const serviceId = (await admin.query(
      'SELECT id FROM catalog_items WHERE organization_id=$1 LIMIT 1',
      [secondId],
    )).rows[0].id;
    const original = {
      schema_version: 1,
      revision,
      entities: { staff: { enabled: true } },
      service_overrides: { [serviceId]: { staff: { required: false } } },
    };
    await admin.query(
      'INSERT INTO organization_entity_publications (organization_id, revision, entity_configuration) VALUES ($1,$2,$3) ON CONFLICT (organization_id) DO UPDATE SET revision=$2, entity_configuration=$3',
      [secondId, revision, original],
    );
    const publish = (document: unknown) => actors.run(second, () => actions.publishBookingRequirements(document, revision));
    const retained = {
      schema_version: 1,
      entities: { ...original.entities, ...draft.entities },
      service_overrides: original.service_overrides,
    };

    expect(await publish(draft)).toMatchObject({ ok: false, code: 'invalid' });
    expect(await publish({ ...retained, service_overrides: {} })).toMatchObject({ ok: false, code: 'invalid' });
    expect(await actors.run(second, () => actions.removeBookingRequirements(revision))).toMatchObject({ ok: false, code: 'invalid' });
    expect(await actors.run(second, actions.readBookingRequirements)).toMatchObject({ data: { entity_configuration: original } });
    expect(await publish(retained)).toMatchObject({ ok: true });
  });

  it('publishes Financial Services protection choices as one template-free enquiry', manyValidations, async () => {
    const { getBusinessTypeForCategory, listBusinessCategories } = await import('@/config/globalConfig');
    const { getOrganizationDetails } = await import('@/services/organizationDetails');
    const { getOrganizationServices } = await import('@/services/organizationServices');
    const category = 'financial_services';

    expect(getBusinessTypeForCategory(category)).toBe('services');
    expect(listBusinessCategories()).toContainEqual({
      id: category,
      display_name: 'Financial Services',
      business_type: 'services',
    });

    const owner = actor(`clerk-protection-${head}`, `owner-protection-${head}`);
    const { rows: [{ id: organizationId }] } = await admin.query(
      'INSERT INTO organizations(user_id,business_name,clerk_org_id,business_category_id) VALUES ($1,$2,$3,$4) RETURNING id',
      [owner.userId, 'Synthetic protection marketplace', owner.orgId, category],
    );
    try {
      await admin.query(
        'INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES ($1,$2,\'owner\')',
        [organizationId, owner.userId],
      );
      const { rows: [{ id: protection }, { id: adviser }] } = await admin.query(
        'INSERT INTO catalog_items(organization_id,type,name) VALUES ($1,\'service\',$2),($1,\'service\',$3) RETURNING id',
        [organizationId, 'Personal Protection', 'Protection Adviser Consultation'],
      );
      const required = { applicable: true, required: true };
      const component = (cover: string) => ({
        ...required,
        applicable_when: { cover_type: [cover, 'combined'] },
        activate_on_selection: true,
      });
      const document = {
        schema_version: 2,
        entities: {
          cover_type: { type: 'enum', role: 'booking_subject', applicable: false, values: [
            { value: 'life', description: 'Life Insurance' },
            { value: 'critical_illness', description: 'Critical Illness Cover' },
            { value: 'combined', description: 'Life + Critical Illness Cover' },
          ] },
          term_years: { type: 'integer', unit: 'years', applicable: false },
          life_amount: { type: 'money', currency: 'GBP', applicable: false },
          illness_amount: { type: 'money', currency: 'GBP', applicable: false },
        },
        service_overrides: { [protection]: {
          cover_type: required,
          term_years: required,
          life_amount: component('life'),
          illness_amount: component('critical_illness'),
        } },
      };
      const operations = [
        { service_id: protection, completion_operation: 'information' },
        { service_id: adviser, completion_operation: 'appointment' },
      ];
      const published = await actors.run(owner, () => actions.publishBookingRequirements(document, null, operations));

      expect(published).toMatchObject({ ok: true });

      if (!published.ok) {
        throw new Error(published.message);
      }

      expect(await getOrganizationDetails(organizationId, true)).toMatchObject({
        organization: { businessCategoryId: category, entity_configuration: { ...document, revision: published.data.revision } },
      });
      expect(await getOrganizationServices(organizationId)).toMatchObject({
        business_category_id: category,
        services: expect.arrayContaining([
          { id: protection, name: 'Personal Protection', completion_operation: 'information' },
          { id: adviser, name: 'Protection Adviser Consultation', completion_operation: 'appointment' },
        ].map(row => expect.objectContaining(row))),
      });
    } finally {
      await admin.query('DELETE FROM organizations WHERE id=$1', [organizationId]);
    }
  });

  it('creates and converts an information service atomically, preserving settings and retry identity', manyValidations, async () => {
    const { rows: [{ id: originalService }] } = await admin.query(
      'SELECT id FROM catalog_items WHERE organization_id=$1',
      [schedulingId],
    );
    const existingDocument = {
      ...draft,
      service_overrides: { [originalService]: { booking_note: { required: true } } },
    };

    expect(await actors.run(schedulingOwner, () => actions.publishBookingRequirements(existingDocument, null)))
      .toMatchObject({ ok: true });

    const state = await actors.run(schedulingOwner, actions.readBookingRequirements);
    if (!state.ok) {
      throw new Error(state.message);
    }
    const before = await actors.run(schedulingOwner, loadServices);
    const snapshot = (before.data ?? []).map(({ id, updatedAt }) => ({ id, updatedAt }));
    const pending = {
      kind: 'create',
      organizationId: schedulingId,
      operation: 'information',
      creationKey: randomUUID(),
      name: 'Information onboarding fixture',
      price: '25',
      duration: '',
      reservationFee: '',
      details: 'Fixture',
    };

    expect(await actions.saveServiceScheduling(pending, state.data.revision)).toMatchObject({ ok: false, code: 'forbidden' });
    expect(await actors.run(second, () => actions.saveServiceScheduling(pending, state.data.revision)))
      .toMatchObject({ ok: false, code: 'forbidden' });
    expect(await actors.run(actor(schedulingOwner.orgId, second.userId), () => actions.saveServiceScheduling(pending, state.data.revision)))
      .toMatchObject({ ok: false, code: 'forbidden' });

    await admin.query(`
      CREATE FUNCTION fail_fixture_scheduling() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.name = 'Information onboarding fixture' AND NEW.config->>'completionOperation' = 'information' THEN
          RAISE EXCEPTION 'Synthetic scheduling publication failure';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER fail_fixture_scheduling BEFORE UPDATE ON catalog_items
        FOR EACH ROW EXECUTE FUNCTION fail_fixture_scheduling();
    `);
    try {
      expect(await actors.run(schedulingOwner, () => actions.saveServiceScheduling(pending, state.data.revision)))
        .toMatchObject({ ok: false });
      expect((await admin.query('SELECT id FROM catalog_items WHERE organization_id=$1 AND name=$2', [schedulingId, pending.name])).rows).toEqual([]);
      expect(await actors.run(schedulingOwner, actions.readBookingRequirements)).toEqual(state);
    } finally {
      await admin.query('DROP TRIGGER fail_fixture_scheduling ON catalog_items; DROP FUNCTION fail_fixture_scheduling()');
    }

    const [created, concurrentRetry] = await Promise.all([
      actors.run(schedulingOwner, () => actions.saveServiceScheduling(pending, state.data.revision)),
      actors.run(schedulingOwner, () => actions.saveServiceScheduling(pending, state.data.revision)),
    ]);

    expect(concurrentRetry).toEqual(created);

    if (!created.ok) {
      throw new Error(created.message);
    }
    const id = created.data.serviceId;
    const result = await actors.run(schedulingOwner, () => actions.saveServiceScheduling(pending, state.data.revision));

    expect(result).toEqual(created);
    expect((await admin.query('SELECT id, config FROM catalog_items WHERE organization_id=$1 AND name=$2', [schedulingId, pending.name])).rows)
      .toEqual([{ id, config: { completionOperation: 'information', price: 25, durationMinutes: 0, reservationFee: 0, details: 'Fixture' } }]);

    // An ordinary save from before an uncertain publication must not retire the committed row.
    expect(await actors.run(schedulingOwner, () => saveServices(
      snapshot.map(service => ({ id: service.id, name: 'Fixture consultation' })),
      { organizationId: schedulingId, activeServices: snapshot },
    ))).toMatchObject({ success: false, error: expect.stringContaining('catalogue changed') });

    const after = await actors.run(schedulingOwner, actions.readBookingRequirements);
    if (!after.ok) {
      throw new Error(after.message);
    }
    const { revision: _new, ...currentDocument } = after.data.entity_configuration!;
    const { revision: _old, ...originalDocument } = state.data.entity_configuration ?? { schema_version: 1, entities: {}, service_overrides: {} };

    expect(currentDocument).toEqual(originalDocument);

    await admin.query(
      'UPDATE catalog_items SET config = config || $2::jsonb WHERE id=$1',
      [id, { extraSetting: true }],
    );
    const loaded = await actors.run(schedulingOwner, loadServices);
    const saved = loaded.data?.find(service => service.id === id);
    const update = {
      kind: 'edit',
      organizationId: schedulingId,
      serviceId: id,
      operation: 'appointment',
      updatedAt: saved?.updatedAt,
      name: pending.name,
      price: '25',
      duration: '40',
      reservationFee: '12',
      details: 'Fixture',
    };

    expect(await actors.run(schedulingOwner, () => actions.saveServiceScheduling(update, state.data.revision)))
      .toMatchObject({ ok: false, code: 'stale' });
    expect(await actors.run(schedulingOwner, () => actions.saveServiceScheduling(update, after.data.revision)))
      .toEqual({ ok: true, data: { serviceId: id } });
    expect(await actors.run(schedulingOwner, () => actions.saveServiceScheduling(update, after.data.revision)))
      .toEqual({ ok: true, data: { serviceId: id } });

    const reconvert = await actors.run(schedulingOwner, actions.readBookingRequirements);
    const reconvertServices = await actors.run(schedulingOwner, loadServices);
    const scheduled = reconvertServices.data?.find(service => service.id === id);
    if (!reconvert.ok || !scheduled) {
      throw new Error('Service readback failed');
    }

    expect(await actors.run(schedulingOwner, () => actions.saveServiceScheduling({
      ...update,
      operation: 'information',
      updatedAt: scheduled.updatedAt,
      duration: '',
      reservationFee: '',
    }, reconvert.data.revision))).toEqual({ ok: true, data: { serviceId: id } });
    expect((await admin.query('SELECT config FROM catalog_items WHERE id=$1', [id])).rows[0].config)
      .toMatchObject({ extraSetting: true, completionOperation: 'information', durationMinutes: 40, reservationFee: 12 });
  });

  it('rejects new information and foreign staff assignments before changing staff rows', async () => {
    const { saveStaff } = await import('./staff');
    const { rows: [member] } = await admin.query('SELECT id, name FROM staff WHERE organization_id=$1', [firstId]);
    const { rows: [scheduled] } = await admin.query(
      'INSERT INTO catalog_items(organization_id,type,name) VALUES ($1,\'service\',\'Staff fixture appointment\') RETURNING id',
      [firstId],
    );
    const { rows: [information] } = await admin.query(
      'INSERT INTO catalog_items(organization_id,type,name,config) VALUES ($1,$2,$3,$4) RETURNING id',
      [firstId, 'service', 'Staff fixture information', { completionOperation: 'information' }],
    );
    const { rows: [foreign] } = await admin.query('SELECT id FROM catalog_items WHERE organization_id=$1', [secondId]);
    for (const serviceId of [information.id, foreign.id]) {
      expect(await actors.run(first, () => saveStaff([{ id: member.id, name: 'Unexpected update', serviceIds: [serviceId] }])))
        .toMatchObject({ success: false });
      expect((await admin.query('SELECT name FROM staff WHERE id=$1', [member.id])).rows[0].name).toBe(member.name);
    }
    await admin.query('INSERT INTO staff_services(staff_id,service_id) VALUES ($1,$2)', [member.id, information.id]);

    expect(await actors.run(first, () => saveStaff([{ id: member.id, name: member.name, serviceIds: [scheduled.id] }])))
      .toMatchObject({ success: true });
    expect((await admin.query('SELECT service_id FROM staff_services WHERE staff_id=$1 ORDER BY service_id', [member.id])).rows)
      .toEqual([scheduled.id, information.id].sort((a, b) => a - b).map(service_id => ({ service_id })));
  });
});
