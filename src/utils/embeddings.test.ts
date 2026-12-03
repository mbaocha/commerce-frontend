import { afterEach, describe, expect, it, vi } from 'vitest';

import { embed } from './embeddings';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('Voyage embedding provider selection', () => {
  const meter = 'http://127.0.0.1:9042/v1/embeddings';

  it('uses the ordinary provider transport outside the run launcher', async () => {
    vi.stubEnv('BOOKING_VOYAGE_METER_URL', undefined);
    vi.stubEnv('DIALOGCART_LOCAL_DEVELOPMENT', undefined);
    vi.stubEnv('VOYAGE_API_KEY', 'synthetic-direct-key');
    const fetch = vi.fn().mockResolvedValue(Response.json({ data: [{ index: 0, embedding: [1] }] }));
    vi.stubGlobal('fetch', fetch);

    await expect(embed('synthetic')).resolves.toEqual([1]);
    expect(fetch).toHaveBeenCalledWith('https://api.voyageai.com/v1/embeddings', expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer synthetic-direct-key' }),
    }));
  });

  it('uses the local capability and rejects redirects on a metered launch', async () => {
    vi.stubEnv('DIALOGCART_LOCAL_DEVELOPMENT', '1');
    vi.stubEnv('BOOKING_VOYAGE_METER_URL', meter);
    vi.stubEnv('BOOKING_VOYAGE_CAPABILITY', 'synthetic-local-capability');
    vi.stubEnv('VOYAGE_API_KEY', '');
    const fetch = vi.fn().mockResolvedValue(Response.json({ data: [{ index: 0, embedding: [1] }] }));
    vi.stubGlobal('fetch', fetch);

    await expect(embed('synthetic')).resolves.toEqual([1]);
    expect(fetch).toHaveBeenCalledWith(meter, expect.objectContaining({
      redirect: 'error',
      headers: expect.objectContaining({ Authorization: 'Bearer synthetic-local-capability' }),
    }));
  });

  it.each(['', 'https://api.voyageai.com/v1/embeddings', meter])(
    'fails without dispatch for disabled, remote or missing-capability settings (%j)',
    async (endpoint) => {
      vi.stubEnv('DIALOGCART_LOCAL_DEVELOPMENT', '1');
      vi.stubEnv('BOOKING_VOYAGE_METER_URL', endpoint);
      vi.stubEnv('BOOKING_VOYAGE_CAPABILITY', '');
      vi.stubEnv('VOYAGE_API_KEY', 'synthetic-unused-direct-key');
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);

      await expect(embed('synthetic')).rejects.toThrow();
      expect(fetch).not.toHaveBeenCalled();
    },
  );
});
