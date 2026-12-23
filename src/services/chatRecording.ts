// Mirror the accepted speech adapter envelope. Publication still requires Core validation.
export function recording(samples: Float32Array, max = 480000) {
  if (samples.length < 8000 || samples.length > max) {
    return null;
  }
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const data = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  bytes.set(new TextEncoder().encode('RIFF'));
  data.setUint32(4, buffer.byteLength - 8, true);
  bytes.set(new TextEncoder().encode('WAVEfmt '), 8);
  data.setUint32(16, 16, true);
  data.setUint16(20, 1, true);
  data.setUint16(22, 1, true);
  data.setUint32(24, 16000, true);
  data.setUint32(28, 32000, true);
  data.setUint16(32, 2, true);
  data.setUint16(34, 16, true);
  bytes.set(new TextEncoder().encode('data'), 36);
  data.setUint32(40, buffer.byteLength - 44, true);
  let active = 0;
  for (const [index, sample] of samples.entries()) {
    const value = Math.round(Math.min(32767, sample * 32768));
    if (!Number.isFinite(sample) || Math.abs(sample) > 1 || ((index < 320 || index >= samples.length - 320) && Math.abs(value) > 1024)) {
      bytes.fill(0);
      return null;
    }
    if (Math.abs(value) > 512) {
      active++;
    }
    data.setInt16(44 + index * 2, value, true);
  }
  if (active < 800) {
    bytes.fill(0);
    return null;
  }
  return new Blob([buffer], { type: 'audio/wav' });
}
