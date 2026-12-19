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
