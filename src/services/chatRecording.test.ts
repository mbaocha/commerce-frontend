import { readFileSync } from 'node:fs';

import { expect, it } from 'vitest';

import { recording } from './chatRecording';

it('requires bounded complete mono speech samples', () => {
  for (const length of [7999, 8000, 480000, 480001]) {
    const samples = new Float32Array(length);

    expect(recording(samples)).toBeNull();

    samples.fill(513 / 32768, 320, 1120);

    expect(recording(samples)?.size).toBe(length === 8000 || length === 480000 ? length * 2 + 44 : undefined);
  }
  const data = new Float32Array(8000);
  data.fill(-513 / 32768, 320, 1119);

  expect(recording(data)).toBeNull();

  data[1119] = -512 / 32768;

  expect(recording(data)).toBeNull();

  data[1119] = -1;
  for (const index of [0, 319, 7680, 7999]) {
    data[index] = 1024 / 32768;

    expect(recording(data)).not.toBeNull();

    data[index] = -1025 / 32768;

    expect(recording(data)).toBeNull();

    data[index] = 0;
  }
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 1.1]) {
    data[400] = bad;

    expect(recording(data)).toBeNull();
  }
});

it('ADR-012 5B: takes up to 60 s only when the caller asks, and keeps the 30 s default', () => {
  const speech = (length: number) => new Float32Array(length).fill(513 / 32768, 320, 1120);

  expect(recording(speech(480001))).toBeNull();
  expect(recording(speech(960000), 960000)?.size).toBe(1_920_044);
  expect(recording(speech(960001), 960000)).toBeNull();
});

it.each([[undefined, 480000], [{ processorOptions: { max: 960000 } }, 960000]])('ADR-012 5B: the worklet keeps %j samples at most', (options, max) => {
  const posted: unknown[] = [];
  let Registered: any;
  class Base {
    port = { postMessage: (value: unknown) => posted.push(value), onmessage: null };
  }
  // eslint-disable-next-line no-new-func
  new Function('AudioWorkletProcessor', 'registerProcessor', readFileSync('public/dialogcart-recorder.js', 'utf8'))(Base, (_: string, value: unknown) => {
    Registered = value;
  });
  const node = new Registered(options);

  expect(node.samples).toHaveLength(max);
  expect(node.process([[new Float32Array(max)]])).toBe(true);
  // Overflow still discards everything.
  expect(node.process([[new Float32Array(128)]])).toBe(false);
  expect(node.samples).toBeNull();
  expect(posted).toEqual([null]);
});
