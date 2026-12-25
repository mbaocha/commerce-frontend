import { Buffer } from 'node:buffer';

// Synthetic audio and Ogg framing only; no real recording is used.

export const tone = (samples: number, amplitude = 8000, quietHead = 0, quietTail = 0) => {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = quietHead; i < samples - quietTail; i++) {
    pcm.writeInt16LE(i % 2 ? amplitude : -amplitude, i * 2);
  }
  return pcm;
};

// One page holding one packet. The checksum is left zero: the module does not read it.
export function page(payload: Buffer, flags = 0) {
  const lacing = [...Array.from({ length: Math.floor(payload.length / 255) }, () => 255), payload.length % 255];
  const header = Buffer.alloc(27);
  header.write('OggS', 0, 'latin1');
  header[5] = flags;
  header[26] = lacing.length;
  return Buffer.concat([header, Buffer.from(lacing), payload]);
}

export function opusHead(channels = 1) {
  const head = Buffer.alloc(19);
  head.write('OpusHead', 0, 'latin1');
  head[8] = 1;
  head[9] = channels;
  return head;
}

export const note = (channels = 1) => Buffer.concat([page(opusHead(channels), 0x02), page(Buffer.from('OpusTags')), page(Buffer.alloc(300, 1), 0x04)]);
