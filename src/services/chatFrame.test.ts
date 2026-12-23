import { describe, expect, it } from 'vitest';

import { frame, frameReader } from './chatFrame';

const stream = (chunks: Uint8Array[], end = true) => {
  const state = { cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      chunks.forEach(chunk => controller.enqueue(chunk));
      if (end) {
        controller.close();
      }
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { body, state };
};
const framed = (text: string) => {
  const json = new TextEncoder().encode(text);
  const result = new Uint8Array(4 + json.length);
  new DataView(result.buffer).setUint32(0, json.length, false);
  result.set(json, 4);
  return result;
};

describe('ADR-012 5B binary frame', () => {
  it('round-trips a header and bytes split across chunks', async () => {
    const data = frame({ a: 1 }, new Uint8Array([1, 2, 3, 4, 5]));
    const reader = frameReader(stream([data.slice(0, 2), data.slice(2, 9), data.slice(9)]).body);

    expect(await reader.header(1000)).toEqual({ a: 1 });
    expect([...await reader.bytes(5, 1000)]).toEqual([1, 2, 3, 4, 5]);
  });

  it.each([['a duplicate key', '{"a":1,"a":2}'], ['non-canonical JSON', '{ "a":1}'], ['invalid JSON', '{'], ['an oversize header', JSON.stringify({ a: 'x'.repeat(4096) })]])('refuses %s', async (_, text) => {
    await expect(frameReader(stream([framed(text)]).body).header(1000)).rejects.toThrow();
  });

  it('refuses bytes beyond the bound', async () => {
    const reader = frameReader(stream([frame({}, new Uint8Array(6))]).body);
    await reader.header(1000);

    await expect(reader.bytes(5, 1000)).rejects.toThrow('Oversize content');
  });

  it('gives up on a stalled header and a stalled body, and cancels the stream', async () => {
    const silent = stream([new Uint8Array(2)], false);
    const header = frameReader(silent.body);

    await expect(header.header(30)).rejects.toThrow('Slow content');

    header.cancel();

    expect(silent.state.cancelled).toBe(true);

    const slow = stream([frame({}, new Uint8Array(3))], false);
    const body = frameReader(slow.body);
    await body.header(30);

    await expect(body.bytes(10, 30)).rejects.toThrow('Slow content');

    body.cancel();

    expect(slow.state.cancelled).toBe(true);
  });
});
