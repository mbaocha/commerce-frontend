// Binary framing shared by the browser and Commerce (ADR-012 5B C0): a u32 big-endian header length,
// a strict UTF-8 JSON header, then the raw bytes. No multipart.
export const FRAME_HEADER = 4096;
export const CUSTOMER_AUDIO = 1_920_044;

// The length-prefixed header; the bytes follow it.
export function frameHead(header: object) {
  const json = new TextEncoder().encode(JSON.stringify(header));
  if (json.length > FRAME_HEADER) {
    throw new Error('Oversize header');
  }
  const head = new Uint8Array(4 + json.length);
  new DataView(head.buffer).setUint32(0, json.length, false);
  head.set(json, 4);
  return head;
}

export function frame(header: object, bytes: Uint8Array) {
  const head = frameHead(header);
  const result = new Uint8Array(head.length + bytes.length);
  result.set(head);
  result.set(bytes, head.length);
  return result;
}

// Reads one frame from a request stream. Each part has its own deadline, and every failure cancels the stream.
export function frameReader(body: ReadableStream<Uint8Array> | null) {
  if (!body) {
    throw new Error('Missing content');
  }
  const reader = body.getReader();
  let rest = new Uint8Array(0);

  async function next(until: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Slow content')), Math.max(0, until - performance.now()));
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function exactly(length: number, until: number) {
    const result = new Uint8Array(length);
    let at = 0;
    while (at < length) {
      if (!rest.length) {
        const { done, value } = await next(until);
        if (done) {
          throw new Error('Truncated content');
        }
        rest = value;
      }
      const taken = rest.subarray(0, length - at);
      result.set(taken, at);
      at += taken.length;
      rest = rest.subarray(taken.length);
    }
    return result;
  }

  return {
    async header(timeout: number): Promise<unknown> {
      const until = performance.now() + timeout;
      const length = new DataView((await exactly(4, until)).buffer).getUint32(0, false);
      if (!length || length > FRAME_HEADER) {
        throw new Error('Invalid header');
      }
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await exactly(length, until));
      const value = JSON.parse(text);
      // Canonical JSON only, so a duplicate key cannot be read two ways.
      if (JSON.stringify(value) !== text) {
        throw new Error('Invalid header');
      }
      return value;
    },
    // The remaining bytes, at most `max`. The caller owns, and zeroes, the result.
    async bytes(max: number, timeout: number) {
      const until = performance.now() + timeout;
      const chunks = [rest];
      let length = rest.length;
      rest = new Uint8Array(0);
      try {
        for (;;) {
          if (length > max) {
            throw new Error('Oversize content');
          }
          const { done, value } = await next(until);
          if (done) {
            break;
          }
          chunks.push(value);
          length += value.length;
        }
        const result = new Uint8Array(length);
        let at = 0;
        for (const chunk of chunks) {
          result.set(chunk, at);
          at += chunk.length;
        }
        return result;
      } finally {
        for (const chunk of chunks) {
          chunk.fill(0);
        }
      }
    },
    // Never awaited: a stalled sender must not delay the refusal.
    cancel() {
      void reader.cancel().catch(() => {});
    },
  };
}
