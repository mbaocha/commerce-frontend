import { Buffer } from 'node:buffer';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeAll, describe, expect, it, vi } from 'vitest';

import { runWorker } from './whatsappQueue';
import { GRANT_SECONDS } from './whatsappTurn';

const statements = vi.hoisted(() => [] as string[]);

// No database: every statement is recorded and finds nothing.
vi.mock('@/libs/DB', () => {
  const query = async (sql: string) => {
    statements.push(sql);
    return { rows: [], rowCount: 0 };
  };
  return { connection: { query, connect: async () => ({ query, release() {} }) } };
});

// What only claimEvent sends.
const eventClaims = () => statements.filter(sql => sql.includes('FROM whatsapp_events e WHERE') && sql.includes('ORDER BY e.seq LIMIT 20')).length;
const deliveryClaims = () => statements.filter(sql => sql.includes('ORDER BY e.seq, d.part')).length;

describe('the text turn flag', () => {
  beforeAll(async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wa-turn-unit-'));
    const key = { id: 'k1', key: Buffer.alloc(32, 1).toString('base64') };
    await writeFile(join(dir, 'data-keys.json'), JSON.stringify({ digest: { current: key }, content: { current: key } }), { mode: 0o600 });
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', dir);
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '');
  });

  it.each([[undefined, false], ['0', false], ['true', false], ['1', true]] as const)('%s claims messages: %s', async (value, claims) => {
    vi.stubEnv('WHATSAPP_TEXT_TURNS', value);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    statements.splice(0);
    const stop = new AbortController();
    const running = runWorker({ signal: stop.signal, meta: {} as never, turn: async () => {}, idleMs: 5 });
    await vi.waitFor(() => expect(deliveryClaims()).toBeGreaterThan(8), { timeout: 10_000 });
    stop.abort();
    await running;

    expect(eventClaims() > 0).toBe(claims);
    expect(statements.some(sql => sql.includes('INSERT INTO chat_visitor_grants'))).toBe(false);
  });

  it('keeps a thread grant under Core\'s one hour limit by a minute', () => {
    expect(3600 - GRANT_SECONDS).toBe(60);
  });
});
