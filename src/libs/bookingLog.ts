import { createHash } from 'node:crypto';

export function bookingKeyHash(key: string | undefined): string | undefined {
  return key ? createHash('sha256').update(key).digest('hex').slice(0, 12) : undefined;
}
