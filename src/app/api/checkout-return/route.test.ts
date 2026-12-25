import { readFileSync } from 'node:fs';
import path from 'node:path';

import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET } from '@/app/api/checkout-return/route';

const db = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock('@/libs/DB', () => ({ db }));

const reference = '51.11111111-1111-4111-8111-111111111111';
const installationId = '33333333-3333-4333-8333-333333333333';
const issuance = (patch: object = {}) => ({
  organizationId: 7,
  meta: {
    checkout_issuance: {
      startedAt: new Date().toISOString(),
      origin: { reference, installationId },
      ...patch,
    },
  },
});

function rows(...results: object[][]) {
  const filters: any[] = [];
  for (const result of results) {
    const where = (filter: any) => {
      filters.push(filter);
      return { limit: async () => result };
    };
    db.select.mockImplementationOnce(() => ({ from: () => ({ where, innerJoin: () => ({ where }) }) }));
  }
  return filters;
}

const get = (r: string) => GET(new Request(`http://localhost/api/checkout-return?r=${r}`));

describe('GET /api/checkout-return', () => {
  beforeEach(() => {
    db.select.mockReset();
    vi.stubEnv('CHECKOUT_RETURN_LINK', '1');
  });

  afterEach(() => vi.unstubAllEnvs());

  it('returns only the enabled, verified web installation origin of the booking organization', async () => {
    const filters = rows([issuance()], [{ origin: 'https://shop.example.org' }]);
    const response = await get(reference);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ href: 'https://shop.example.org' });

    const query = new PgDialect().sqlToQuery(filters[1]);

    expect(query.params).toEqual([7, installationId, 'web', true]);
    expect(query.sql).toContain('"verified_at" <= clock_timestamp()');
  });

  it.each([
    ['missing', '', []],
    ['malformed', '51.abc', []],
    ['out of range booking', reference.replace('51.', '9999999999.'), []],
    ['unknown booking', reference, [[]]],
    ['altered or foreign', reference.replace('51.1', '51.2'), [[issuance()]]],
    ['without origin', reference, [[issuance({ origin: undefined })]]],
    ['older than 30 days', reference, [[issuance({ startedAt: new Date(Date.now() - 31 * 86_400_000).toISOString() })]]],
    ['without a start time', reference, [[issuance({ startedAt: undefined })]]],
    ['with no usable installation or endpoint', reference, [[issuance()], [], []]],
  ] as [string, string, object[][]][])('answers 404 for a reference that is %s', async (_name, value, results) => {
    rows(...results);
    const response = await get(value);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'not_found' });
    expect(db.select).toHaveBeenCalledTimes(results.length);
  });

  it('links a WhatsApp number from the active endpoint of the booking organization', async () => {
    const filters = rows([issuance()], [], [{ number: '+441234567890' }]);
    const response = await get(reference);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ href: 'https://wa.me/441234567890' });

    const query = new PgDialect().sqlToQuery(filters[2]);

    expect(query.params).toEqual([7, installationId, true, 'whatsapp', true]);
    expect(query.sql).toContain('"verified_at" <= clock_timestamp()');
  });

  it('answers 404 for an endpoint without a display number', async () => {
    rows([issuance()], [], [{ number: null }]);

    expect((await get(reference)).status).toBe(404);
  });

  it('resolves nothing while the flag is off', async () => {
    vi.stubEnv('CHECKOUT_RETURN_LINK', '');

    expect((await get(reference)).status).toBe(404);
    expect(db.select).not.toHaveBeenCalled();
  });
});

describe('checkout-return.html', () => {
  const page = readFileSync(path.join(process.cwd(), 'public/checkout-return.html'), 'utf8');
  const script = /<script>([\s\S]*)<\/script>/.exec(page)![1]!;

  async function run(search: string, status: number, body: unknown) {
    const nodes: Record<string, any> = { 'return': { hidden: true }, 'return-link': {} };
    const fetch = vi.fn().mockResolvedValue({ status, json: async () => body });
    // eslint-disable-next-line no-new-func
    new Function('window', 'document', 'fetch', script)(
      { location: { search } },
      { getElementById: (id: string) => nodes[id] },
      fetch,
    );
    await new Promise(resolve => setTimeout(resolve, 0));
    return { nodes, fetch };
  }

  it('shows the link for an https destination, keeping any path prefix', async () => {
    const { nodes, fetch } = await run(`?r=${reference}`, 200, { href: 'https://shop.example.org' });

    expect(fetch.mock.calls[0]![0]).toBe(`api/checkout-return?r=${reference}`);
    expect(nodes.return.hidden).toBe(false);
    expect(nodes['return-link'].href).toBe('https://shop.example.org');
  });

  it.each([
    [404, { error: 'not_found' }],
    [200, { href: 'javascript:alert(1)' }],
    [200, { href: 'http://shop.example.org' }],
  ])('keeps the plain text for status %s %j', async (status, body) => {
    expect((await run(`?r=${reference}`, status, body)).nodes.return.hidden).toBe(true);
  });

  it('asks nothing without a reference', async () => {
    expect((await run('', 200, {})).fetch).not.toHaveBeenCalled();
    expect(page).toContain('Return to your conversation for the current payment status.');
  });
});
